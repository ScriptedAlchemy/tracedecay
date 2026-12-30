//! Answer Blood's typed questions about sealed rows, write the response values
//! it names and lend candidate lists and graphs for one synchronous call.
use std::cmp::Ordering;
use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::Result;
use tracedecay_code_index::chunks::CodeIndexUnresolvedReferenceV1 as Row;
use tracedecay_domain::RelationEdgeKindV1;

use super::{GenerationIndex, MemberCalls, PathSearch, Query, Selection, SymbolGroup, VISIT_LIMIT};
use crate::capture::Roster;
use crate::declarations::{Anchor, GroupAction, groups};
use crate::facts::{self, Relation, Symbol};
use crate::traversal::{Direction, Edge, Evidence, Follow, Graph, Node, Report, Rows};
use crate::{Control, blood, native_error};

#[repr(C)]
pub(super) struct SelectionHost {
    context: usize,
    ask: usize,
    lend: usize,
    limit: usize,
    depth: u32,
    has_member: bool,
}

unsafe extern "C" {
    fn td_selection_candidates(
        host: &SelectionHost,
        purpose: u32,
        limit: u64,
        ids: *const u32,
        count: usize,
        total: u64,
        reply: *mut u64,
        reply_len: usize,
        storage: *mut u64,
        len: usize,
    ) -> u32;
    fn td_selection_admit(host: &SelectionHost, symbol: u64, storage: *mut u64, len: usize) -> u32;
    fn td_selection_walk(
        host: &SelectionHost,
        truncated: bool,
        edges: *const usize,
        count: usize,
        storage: *mut u64,
        len: usize,
    ) -> u32;
    fn td_selection_edge(
        host: &SelectionHost,
        edge: u64,
        imports_only: bool,
        storage: *mut u64,
        len: usize,
    ) -> u32;
    fn td_selection_group(
        host: &SelectionHost,
        seed: u64,
        direct: bool,
        truncated: bool,
        callers: *const usize,
        count: usize,
        storage: *mut u64,
        len: usize,
    ) -> u32;
    fn td_selection_test(
        host: &SelectionHost,
        node: u64,
        route: *const usize,
        count: usize,
        storage: *mut u64,
        len: usize,
    ) -> u32;
    fn td_selection_path(
        host: &SelectionHost,
        seed: u64,
        truncated: bool,
        visited: u64,
        found: bool,
        route: *const usize,
        count: usize,
        storage: *mut u64,
        len: usize,
    ) -> u32;
}

/// The graph one lend opens, unpacked from `graph_plan` in Blood.
#[derive(Clone, Copy)]
struct GraphPlan {
    outgoing: bool,
    follow: u64,
    near: bool,
    imports: u64,
    shape: u64,
}

impl From<u64> for GraphPlan {
    fn from(word: u64) -> Self {
        Self {
            outgoing: word & 1 != 0,
            follow: (word >> 1) & 3,
            near: word & 8 != 0,
            imports: (word >> 4) & 3,
            shape: word >> 6,
        }
    }
}

type References<'a> = Box<dyn Iterator<Item = &'a Row> + 'a>;

/// What one Blood export may observe and write. `graph` is set while evidence
/// IDs address it.
pub(super) struct Host<'a, 'r> {
    pub(super) index: &'a GenerationIndex,
    pub(super) prepared: &'a Roster,
    query: &'a Query,
    pub(super) control: &'a Control,
    pub(super) result: &'r mut Selection,
    graph: Option<&'r Graph<'a>>,
    // The ordinal and position of the next unresolved row. Each pass that
    // Blood makes asks for rows in sealed order.
    cursor: Option<(usize, References<'a>)>,
    // Rows Blood is ordering, by ordinal, because it returns to them later.
    retained: Vec<(usize, &'a Row)>,
    error: Option<napi::Error>,
}

impl<'a, 'r> Host<'a, 'r> {
    pub(super) fn new(
        index: &'a GenerationIndex,
        prepared: &'a Roster,
        query: &'a Query,
        control: &'a Control,
        result: &'r mut Selection,
    ) -> Self {
        Self {
            index,
            prepared,
            query,
            control,
            result,
            graph: None,
            cursor: None,
            retained: Vec::new(),
            error: None,
        }
    }

    /// Lend this host to one Blood export and surface what a callback recorded.
    pub(super) fn invoke(&mut self, export: impl FnOnce(&SelectionHost) -> u32) -> Result<u32> {
        let limit = self.query.limit;
        let depth = self.query.depth;
        let has_member = self.query.member.is_some();
        let host = SelectionHost {
            context: std::ptr::from_mut(self) as usize,
            ask: ask as *const () as usize,
            lend: lend as *const () as usize,
            limit,
            depth,
            has_member,
        };
        let status = blood::checked(export(&host))?;
        if let Some(error) = self.error.take() {
            return Err(error);
        }
        Ok(status)
    }

    fn call(&mut self, export: impl FnOnce(&SelectionHost) -> u32) -> Result<u32> {
        match self.invoke(export)? {
            status @ (1 | 2) => Ok(status),
            _ => Err(native_error("Blood selection failed")),
        }
    }

    fn scoped<'s>(&'s mut self, graph: &'s Graph<'a>) -> Host<'a, 's> {
        Host {
            graph: Some(graph),
            ..Host::new(
                self.index,
                self.prepared,
                self.query,
                self.control,
                &mut *self.result,
            )
        }
    }

    fn identifier(&self, node: Node) -> String {
        let sealed = &self.index.sealed;
        match node {
            Node::Symbol(id) => sealed.symbols().symbols[id].occurrence.to_string(),
            Node::File(file) => format!("file:{}", sealed.snapshot().files[file].logical_path),
        }
    }

    fn anchor(&self, id: usize) -> Result<&'a Anchor> {
        self.index
            .selectable(id)
            .ok_or_else(|| native_error("missing symbol anchor"))
    }

    fn symbol(&self, id: usize) -> Result<Symbol> {
        let anchor = self.anchor(id)?;
        let path = &self.index.sealed.snapshot().files[anchor.file()].logical_path;
        let row = &self.index.sealed.symbols().symbols[id];
        let mut symbol = facts::symbol(row, path, anchor.span(), false);
        symbol.signature = symbol
            .signature
            .filter(|value| value.encode_utf16().count() <= 2048);
        Ok(symbol)
    }

    fn edge(&self, id: usize) -> Result<Edge<'a>> {
        self.graph
            .map(|graph| graph.edge(id))
            .ok_or_else(|| native_error("invalid Blood edge admission"))
    }

    fn relation(&self, id: usize) -> Result<Relation> {
        let edge = self.edge(id)?;
        let structural = |kind: &str, authority: &str, start: u64, name: Option<&str>| Relation {
            source: self.identifier(edge.source),
            target: self.identifier(edge.target),
            kind: kind.to_owned(),
            authority: authority.to_owned(),
            start_byte: start as u32,
            end_byte: start as u32,
            name: name.map(str::to_owned),
        };
        Ok(match edge.evidence {
            Evidence::Relation(row) => facts::relation(row)?,
            Evidence::Import {
                start,
                name,
                module,
            } => {
                let authority = if module {
                    "module_resolved"
                } else {
                    "name_resolved"
                };
                structural("imports", authority, start, name)
            }
            Evidence::Membership => structural("contains", "file_membership", 0, None),
        })
    }

    fn member_calls(&mut self) -> Result<&mut MemberCalls> {
        self.result
            .member_calls
            .as_mut()
            .ok_or_else(|| native_error("invalid Blood member evidence"))
    }

    fn group_row(&mut self) -> Result<&mut SymbolGroup> {
        self.result
            .symbol_groups
            .as_mut()
            .and_then(|rows| rows.last_mut())
            .ok_or_else(|| native_error("invalid Blood caller group"))
    }

    fn reference(&mut self, ordinal: usize) -> Result<&'a Row> {
        if let Ok(at) = self.retained_at(ordinal) {
            return Ok(self.retained[at].1);
        }
        let (index, control) = (self.index, self.control);
        let resumed = self.cursor.take().filter(|(next, _)| *next <= ordinal);
        let (mut next, mut rows) = resumed.unwrap_or_else(|| {
            let rows = index.sealed.unresolved_references().map(|(_, row)| row);
            let rows: References<'a> = Box::new(rows);
            (0, rows)
        });
        let row = loop {
            // One request can skip most of the generation.
            if next % 1024 == 0 {
                control.checkpoint()?;
            }
            let row = rows
                .next()
                .ok_or_else(|| native_error("missing unresolved reference"))?;
            next += 1;
            if next > ordinal {
                break row;
            }
        };
        self.cursor = Some((next, rows));
        Ok(row)
    }

    fn retained_at(&self, ordinal: usize) -> std::result::Result<usize, usize> {
        self.retained.binary_search_by_key(&ordinal, |&(id, _)| id)
    }

    fn describe(&self, row: &Row, source: usize, words: &mut [u64]) {
        let place = self.index.place(Node::Symbol(source));
        words.copy_from_slice(&[
            row.evidence_span.start_byte,
            row.evidence_span.end_byte,
            row.reference_name.encode_utf16().count() as u64,
            place.map_or(0, |(rank, _)| u64::from(rank)),
        ]);
    }

    // Describe an unresolved call only if it matches the requested pattern.
    fn member_site(&mut self, ordinal: usize, source: usize, words: &mut [u64]) -> Result<bool> {
        let query = self.query;
        let Some((exact, suffix)) = &query.member else {
            return Err(native_error("missing member pattern"));
        };
        let row = self.reference(ordinal)?;
        let matched = row.kind == RelationEdgeKindV1::Calls
            && (row.reference_name == *exact || row.reference_name.ends_with(suffix));
        if matched {
            self.describe(row, source, words);
        }
        Ok(matched)
    }

    // Question and write numbers are defined by `selector_execution.blood`.
    fn answer(
        &mut self,
        question: u32,
        first: u64,
        second: u64,
        words: &mut [u64],
    ) -> Result<bool> {
        let index = self.index;
        let id = first as usize;
        let node = || {
            if second == 0 {
                Node::Symbol(id)
            } else {
                Node::File(id)
            }
        };
        match question {
            1 => self.control.checkpoint()?,
            2 => return Ok(index.selectable(id).is_some_and(Anchor::renderable)),
            3 => words[0] = index.file_of(id).map_or(0, |file| file as u64 + 1),
            4 => {
                let edge = self.edge(id)?;
                let evidence = match edge.evidence {
                    Evidence::Relation(_) => 1,
                    Evidence::Import { .. } => 2,
                    Evidence::Membership => 3,
                };
                words.copy_from_slice(&[edge.source.key(), edge.target.key(), evidence]);
            }
            5 => return Ok(index.sealed.symbols().symbols[id].kind == "method"),
            6 => {
                let symbols = &index.sealed.symbols().symbols;
                let (row, selected) = (&symbols[id], &symbols[second as usize]);
                return Ok(row.kind == selected.kind && row.simple_name == selected.simple_name);
            }
            7 => return self.member_site(id, second as usize, words),
            8 => {
                words[0] = self
                    .query
                    .selector
                    .path
                    .as_ref()
                    .and_then(|path| index.file(path))
                    .map_or(0, |file| file as u64 + 1);
            }
            9 => {
                let row = self.reference(id)?;
                if let Err(at) = self.retained_at(id) {
                    self.retained.insert(at, (id, row));
                }
                self.describe(row, second as usize, words);
            }
            10 => {
                let left = &self.reference(id)?.reference_name;
                let right = &self.reference(second as usize)?.reference_name;
                words[0] = match left.cmp(right) {
                    Ordering::Less => 1,
                    Ordering::Equal => 2,
                    Ordering::Greater => 3,
                };
            }
            20 => {
                return Err(native_error(match first {
                    1 => "missing declaration prefix",
                    2 => "missing symbol anchor",
                    3 => "invalid Blood result membership",
                    4 => "invalid Blood node admission",
                    5 => "invalid Blood edge admission",
                    6 => "invalid Blood caller group",
                    7 => "invalid Blood member evidence",
                    8 => "invalid Blood traversal mode",
                    9 => "invalid unresolved endpoint",
                    _ => "unknown Blood query request",
                }));
            }
            21 => self.result.truncated = true,
            22 => {
                let file = facts::file(&index.sealed.snapshot().files[id])?;
                self.result.files.push(file);
            }
            23 => {
                let symbol = self.symbol(id)?;
                self.result.symbols.push(symbol);
            }
            24 => {
                let node = self.identifier(node());
                self.result.nodes.push(node);
            }
            25 => {
                let relation = self.relation(id)?;
                self.result.relations.push(relation);
            }
            26 => self.result.candidates.clear(),
            27 => {
                let candidate = self.identifier(Node::Symbol(id));
                self.result.candidates.push(candidate);
            }
            28 => {
                let symbol = self.identifier(Node::Symbol(id));
                self.result
                    .symbol_groups
                    .get_or_insert_with(Vec::new)
                    .push(SymbolGroup {
                        symbol,
                        callers: Vec::new(),
                        tests: Vec::new(),
                    });
            }
            29 => {
                let caller = self.identifier(Node::Symbol(id));
                self.group_row()?.callers.push(caller);
            }
            30 => {
                let test = self.identifier(node());
                self.group_row()?.tests.push(test);
            }
            31 => {
                let endpoint = if first == 1 { "from" } else { "to" };
                self.result.path_search = Some(PathSearch {
                    unresolved_endpoint: Some(endpoint.to_owned()),
                    ..PathSearch::default()
                });
            }
            32 => {
                self.result.path_search = Some(PathSearch {
                    found: second & 1 != 0,
                    visited_symbols: u32::try_from(first).map_err(native_error)?,
                    walk_truncated: second & 2 != 0,
                    unresolved_endpoint: None,
                });
            }
            33 => {
                self.result.member_calls = Some(MemberCalls {
                    sources: Vec::new(),
                    same_name_count: u32::try_from(first).map_err(native_error)?,
                    incomplete_sources: Vec::new(),
                    truncated: false,
                });
            }
            34 => {
                let source = self.symbol(id)?;
                self.member_calls()?.sources.push(source);
            }
            35 => self.member_calls()?.truncated = true,
            36 => {
                let row = self.reference(id)?;
                self.result.unresolved.push(facts::reference(row));
            }
            37 => self.result.unresolved_truncated = true,
            38 => {
                let source = self.reference(id)?.from_occurrence.to_string();
                self.member_calls()?.incomplete_sources.push(source);
            }
            _ => return Err(native_error("unknown Blood query request")),
        }
        Ok(true)
    }

    fn graph(&mut self, plan: GraphPlan, seed: usize) -> Result<Graph<'a>> {
        let direction = if plan.outgoing {
            Direction::Outgoing
        } else {
            Direction::Incoming
        };
        let follow = match plan.follow {
            1 => Follow::Calls,
            2 => Follow::Dependencies,
            3 => Follow::References(seed),
            _ => return Err(native_error("invalid Blood traversal mode")),
        };
        let mut graph = Graph::collect(
            self.index,
            direction,
            follow,
            plan.near.then_some(seed),
            self.control,
        )?;
        if plan.imports != 0 {
            self.add_imports(&mut graph, plan.imports == 2)?;
        }
        Ok(graph)
    }

    // Walk the seed's tests and, when asked, its direct callers.
    fn group(
        &mut self,
        rows: &mut Rows<'_, 'a>,
        seed: usize,
        direct: bool,
        storage: &mut [u64],
    ) -> Result<()> {
        let (index, control) = (self.index, self.control);
        rows.with_walk(
            [Node::Symbol(seed)],
            self.query.depth,
            VISIT_LIMIT,
            Report::Tests(index.tests.routes()),
            control,
            |walk| {
                // SAFETY: the walk and storage outlive each synchronous call.
                self.call(|host| unsafe {
                    td_selection_group(
                        host,
                        seed as u64,
                        direct,
                        walk.truncated,
                        walk.direct.as_ptr(),
                        walk.direct.len(),
                        storage.as_mut_ptr(),
                        storage.len(),
                    )
                })?;
                for (node, route) in walk.routes() {
                    self.call(|host| unsafe {
                        td_selection_test(
                            host,
                            node.key(),
                            route.as_ptr(),
                            route.len(),
                            storage.as_mut_ptr(),
                            storage.len(),
                        )
                    })?;
                }
                Ok(())
            },
        )
    }

    fn affected(&mut self, ids: &mut [u32], plan: GraphPlan, storage: &mut [u64]) -> Result<()> {
        let graph = self.graph(plan, 0)?;
        let control = self.control;
        let mut host = self.scoped(&graph);
        graph.with_rows(control, |rows| {
            groups(ids, |action, id| {
                match action {
                    GroupAction::Admit => {
                        // SAFETY: storage is exclusively lent for this call.
                        let status = host.call(|host| unsafe {
                            td_selection_admit(host, id as u64, storage.as_mut_ptr(), storage.len())
                        })?;
                        return Ok(status == 1);
                    }
                    GroupAction::Callers => host.group(rows, id, true, storage)?,
                    GroupAction::Imports => {
                        for edge in rows.at(Node::Symbol(id)) {
                            // SAFETY: storage is exclusively lent for this call.
                            host.call(|host| unsafe {
                                td_selection_edge(
                                    host,
                                    edge as u64,
                                    true,
                                    storage.as_mut_ptr(),
                                    storage.len(),
                                )
                            })?;
                        }
                    }
                }
                Ok(true)
            })
        })
    }

    fn lend_candidates(
        &mut self,
        purpose: u32,
        limit: usize,
        plan: GraphPlan,
        reply: &mut [u64],
        storage: &mut [u64],
    ) -> Result<u32> {
        let query = self.query;
        let (selector, ranges) = match purpose {
            1 | 3 => (&query.selector, None),
            2 => (
                query
                    .to
                    .as_ref()
                    .ok_or_else(|| native_error("missing path destination"))?,
                None,
            ),
            4 => (&query.selector, query.ranges.as_deref()),
            _ => return Err(native_error("unknown Blood query request")),
        };
        let (index, control) = (self.index, self.control);
        index.with_candidates(selector, ranges, limit, control, |ids, total| {
            // SAFETY: candidates, reply and storage are disjoint and lent only here.
            let status = self.call(|host| unsafe {
                td_selection_candidates(
                    host,
                    purpose,
                    limit as u64,
                    ids.as_ptr(),
                    ids.len(),
                    total as u64,
                    reply.as_mut_ptr(),
                    reply.len(),
                    storage.as_mut_ptr(),
                    storage.len(),
                )
            })?;
            if purpose == 4 {
                self.affected(ids, plan, storage)?;
            }
            Ok(status)
        })
    }

    fn lend_graph(
        &mut self,
        seed: usize,
        stop: usize,
        plan: GraphPlan,
        storage: &mut [u64],
    ) -> Result<u32> {
        let graph = self.graph(plan, seed)?;
        let (control, depth) = (self.control, self.query.depth);
        let mut host = self.scoped(&graph);
        match plan.shape {
            1 | 2 => {
                let report = if plan.shape == 2 {
                    Report::Dependencies
                } else {
                    Report::Edges
                };
                graph.with_rows(control, |rows| {
                    rows.with_walk(
                        [Node::Symbol(seed)],
                        depth,
                        VISIT_LIMIT,
                        report,
                        control,
                        |walk| {
                            // SAFETY: the walk and storage outlive this call.
                            host.call(|host| unsafe {
                                td_selection_walk(
                                    host,
                                    walk.truncated,
                                    walk.edges.as_ptr(),
                                    walk.edges.len(),
                                    storage.as_mut_ptr(),
                                    storage.len(),
                                )
                            })
                        },
                    )
                })?;
                if let Some(edge) = graph.membership() {
                    // SAFETY: storage is exclusively lent for this call.
                    host.call(|host| unsafe {
                        td_selection_edge(
                            host,
                            edge as u64,
                            false,
                            storage.as_mut_ptr(),
                            storage.len(),
                        )
                    })?;
                }
                Ok(1)
            }
            3 => {
                graph.with_rows(control, |rows| host.group(rows, seed, false, storage))?;
                Ok(1)
            }
            4 => graph.with_rows(control, |rows| {
                rows.with_walk(
                    [Node::Symbol(seed)],
                    depth,
                    VISIT_LIMIT,
                    Report::To(Node::Symbol(stop)),
                    control,
                    |walk| {
                        let found = walk.routes().next();
                        let route = found.map_or(&[][..], |(_, route)| route);
                        // SAFETY: the route and storage outlive this call.
                        host.call(|host| unsafe {
                            td_selection_path(
                                host,
                                seed as u64,
                                walk.truncated,
                                walk.count as u64,
                                found.is_some(),
                                route.as_ptr(),
                                route.len(),
                                storage.as_mut_ptr(),
                                storage.len(),
                            )
                        })
                    },
                )
            }),
            _ => Err(native_error("invalid Blood traversal mode")),
        }
    }
}

unsafe extern "C" fn ask(
    context: usize,
    question: u32,
    first: u64,
    second: u64,
    words: *mut u64,
    len: usize,
) -> u32 {
    if words.is_null() || len == 0 {
        return 0;
    }
    // SAFETY: the export that received this context lends it and `words` to
    // serial callbacks only.
    let (host, words) = unsafe {
        (
            &mut *(context as *mut Host<'_, '_>),
            std::slice::from_raw_parts_mut(words, len),
        )
    };
    match catch_unwind(AssertUnwindSafe(|| {
        host.answer(question, first, second, words)
    }))
    .unwrap_or_else(|_| Err(native_error("query provider panicked")))
    {
        Ok(true) => 1,
        Ok(false) => 2,
        Err(error) => {
            host.error = Some(error);
            0
        }
    }
}

unsafe extern "C" fn lend(
    context: usize,
    scope: u32,
    first: u64,
    second: u64,
    plan: u64,
    reply: *mut u64,
    reply_len: usize,
    storage: *mut u64,
    len: usize,
) -> u32 {
    if reply.is_null() || reply_len == 0 || storage.is_null() || len == 0 {
        return 0;
    }
    let plan = GraphPlan::from(plan);
    // SAFETY: Blood lends the host, reply words and result storage
    // until this callback returns, and does not touch them meanwhile.
    let (host, reply, storage) = unsafe {
        (
            &mut *(context as *mut Host<'_, '_>),
            std::slice::from_raw_parts_mut(reply, reply_len),
            std::slice::from_raw_parts_mut(storage, len),
        )
    };
    match catch_unwind(AssertUnwindSafe(|| match scope {
        1 => host.lend_candidates(first as u32, second as usize, plan, reply, storage),
        2 => host.lend_graph(first as usize, second as usize, plan, storage),
        _ => Err(native_error("unknown Blood query request")),
    }))
    .unwrap_or_else(|_| Err(native_error("query provider panicked")))
    {
        Ok(status) => status,
        Err(error) => {
            host.error = Some(error);
            0
        }
    }
}
