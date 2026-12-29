//! Bounded project-code reads over the retained sealed generation.

use std::collections::{BTreeSet, HashMap, HashSet};

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::chunks::CodeIndexUnresolvedReferenceV1;
use tracedecay_code_index::extract::ParseOutcomeV1;
use tracedecay_code_index::production::{
    CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1,
};
use tracedecay_code_index::test_attribution::GenerationTestJoinDispositionV1;
use tracedecay_code_index::{is_test_file, is_test_marker};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, EdgeAuthorityV1, RelationEdgeKindV1, SnapshotFileDispositionV1,
    SourceSpan, SymbolOccurrenceId,
};

use crate::capture::Roster;
use crate::declarations::{
    Anchor, Chunk, Directory, EvidenceTable, GroupAction, Layout, QueryWindow, RelationInput, Site,
    SymbolInfo, groups,
};
use crate::facts::{self, File, Reference, Relation, Symbol};
use crate::traversal::{
    Direction, Edge, Evidence, Follow, Graph, GraphScope, Node, Report, Rows, Walk,
};
use crate::{
    Control,
    blood::{self, OrdinalSet},
    native_error, production_error,
};

const VISIT_LIMIT: usize = 2000;

unsafe extern "C" {
    fn td_render(
        words: *mut u64,
        len: usize,
        action: u32,
        id: u64,
        source: u64,
        target: u64,
        visible: u32,
    ) -> u32;
}

mod dependencies;
mod dispatch;
mod references;

#[derive(Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub(crate) enum Operation {
    Status = 1,
    Symbols,
    Callers,
    Callees,
    References,
    Impact,
    Tests,
    Affected,
    Path,
}

#[derive(Default)]
pub(crate) struct Selector {
    pub path: Option<String>,
    pub name: Option<String>,
    pub line: Option<u32>,
}

#[repr(C)]
#[napi(object)]
pub struct LineRange {
    pub start: u32,
    pub end: u32,
}

pub(crate) struct Query {
    pub operation: Operation,
    pub selector: Selector,
    pub to: Option<Selector>,
    pub ranges: Option<Vec<LineRange>>,
    pub member: Option<(String, String)>,
    pub limit: usize,
    pub depth: u32,
}

#[napi(object, object_from_js = false)]
#[derive(Clone, Default)]
pub struct Summary {
    pub nodes: u32,
    pub edges: u32,
    pub files: u32,
    pub pending: u32,
    pub indexed_languages: Vec<String>,
}

#[napi(object, object_from_js = false)]
pub struct Selection {
    pub summary: Summary,
    pub state: String,
    // Declarations behind either identifier list below.
    pub symbols: Vec<Symbol>,
    pub candidates: Vec<String>,
    // Admission order. A `file:` identifier names a file in `files`.
    pub nodes: Vec<String>,
    pub files: Vec<File>,
    pub relations: Vec<Relation>,
    pub unresolved: Vec<Reference>,
    pub member_calls: Option<MemberCalls>,
    pub symbol_groups: Option<Vec<SymbolGroup>>,
    pub path_search: Option<PathSearch>,
    pub unresolved_imports: bool,
    pub truncated: bool,
    /// Only `unresolved` left rows out.
    pub unresolved_truncated: bool,
}

impl Selection {
    /// The answer before any declaration is admitted. Only a census is
    /// complete without one.
    pub(crate) fn empty(summary: Summary, operation: Operation) -> Self {
        let state = if operation == Operation::Status {
            "not-required"
        } else {
            "unavailable"
        };
        Self {
            summary,
            state: state.to_owned(),
            symbols: Vec::new(),
            candidates: Vec::new(),
            nodes: Vec::new(),
            files: Vec::new(),
            relations: Vec::new(),
            unresolved: Vec::new(),
            member_calls: None,
            symbol_groups: None,
            path_search: None,
            unresolved_imports: false,
            truncated: false,
            unresolved_truncated: false,
        }
    }
}

#[napi(object, object_from_js = false)]
pub struct SymbolGroup {
    pub symbol: String,
    pub callers: Vec<String>,
    pub tests: Vec<String>,
}

#[napi(object, object_from_js = false)]
#[derive(Default)]
pub struct PathSearch {
    pub found: bool,
    pub visited_symbols: u32,
    pub walk_truncated: bool,
    pub unresolved_endpoint: Option<String>,
}

#[napi(object, object_from_js = false)]
pub struct MemberCalls {
    pub sources: Vec<Symbol>,
    pub same_name_count: u32,
    pub incomplete_sources: Vec<String>,
    pub truncated: bool,
}

/// A declaration that a walk arrives at, `hop` steps from where it started.
#[napi(object, object_from_js = false)]
pub struct Reached {
    pub path: String,
    pub name: String,
    pub qualified_name: String,
    pub kind: String,
    pub visibility: String,
    pub hop: u32,
}

pub(crate) struct GenerationIndex {
    // Keep file, symbol and reference ordinals with the generation they address.
    pub(crate) sealed: CodeIndexPublishedGenerationV1,
    pub(crate) tests: TestRoots,
    layout: Layout,
    declarations: Directory,
    evidence: EvidenceTable,
    summary: Summary,
}

pub(crate) enum TestRoots {
    Current(OrdinalSet),
    Limited(OrdinalSet),
}

impl TestRoots {
    pub(crate) fn limited(&self) -> bool {
        matches!(self, Self::Limited(_))
    }

    pub(crate) fn confirmed(&self, id: usize) -> bool {
        matches!(self, Self::Current(bits) if bits.contains(id))
    }

    pub(crate) fn potential(&self, id: usize) -> Option<bool> {
        match self {
            Self::Limited(bits) => Some(bits.contains(id)),
            Self::Current(_) => None,
        }
    }

    pub(crate) fn routes(&self) -> &[u64] {
        match self {
            Self::Current(bits) => bits.words(),
            Self::Limited(_) => &[],
        }
    }

    fn bytes(&self) -> usize {
        match self {
            Self::Current(bits) | Self::Limited(bits) => std::mem::size_of_val(bits.words()),
        }
    }
}

impl GenerationIndex {
    pub(crate) fn prepare(
        sealed: CodeIndexPublishedGenerationV1,
        prepared: &Roster,
        control: &Control,
    ) -> Result<Self> {
        let snapshot = &sealed.snapshot().files;
        if snapshot.len() != prepared.len() {
            return Err(native_error(
                "sealed file count differs from the prepared roster",
            ));
        }
        // Finish attribution before allocating per-line source offsets.
        let limited = match sealed.prepare_test_attribution(control) {
            Ok(_) => false,
            Err(CodeIndexProductionErrorV1::TestAttributionLimit) => true,
            Err(error) => return Err(production_error(error)),
        };
        let mut paths = HashMap::new();
        let mut sources = Vec::with_capacity(snapshot.len());
        let mut indexed_languages = BTreeSet::new();
        let unread: HashSet<_> = sealed
            .analysis_coverage()
            .filter(|(_, batch)| matches!(batch.parse_outcome, ParseOutcomeV1::NotRead { .. }))
            .map(|(path, _)| path)
            .collect();
        let mut present = 0;
        for (index, row) in snapshot.iter().enumerate() {
            control.checkpoint()?;
            let view = prepared
                .get(&row.logical_path)
                .filter(|view| &view.file == row)
                .ok_or_else(|| native_error("sealed file differs from the prepared roster"))?;
            let mut source = None;
            if row.disposition == SnapshotFileDispositionV1::Present
                && !unread.contains(row.logical_path.as_str())
            {
                present += 1;
                let language = row
                    .language
                    .as_ref()
                    .ok_or_else(|| native_error("missing file language"))?;
                indexed_languages.insert(language.to_string());
                paths.insert(
                    &row.file_occurrence_id,
                    (index, limited && is_test_file(&row.logical_path)),
                );
                let bytes = view
                    .captured
                    .as_ref()
                    .ok_or_else(|| native_error("missing captured source"))?
                    .source_bytes
                    .as_ref();
                source = Some(bytes);
            }
            sources.push((view.rank, source, Vec::new()));
        }
        let symbols = &sealed.symbols().symbols;
        let mut markers = HashSet::new();
        let mut ordinals = HashMap::with_capacity(symbols.len());
        let mut metadata = Vec::with_capacity(symbols.len());
        for (id, symbol) in symbols.iter().enumerate() {
            control.checkpoint()?;
            if limited && is_test_marker(symbol) {
                markers.insert(&symbol.occurrence);
            }
            ordinals.insert(&symbol.occurrence, id);
            metadata.push(SymbolInfo::from(symbol.as_ref()));
        }
        let mut roots = HashSet::new();
        for chunk in sealed.chunks().chunks() {
            control.checkpoint()?;
            let anchor = &chunk.anchor;
            if let Some(id) = &anchor.symbol_occurrence_id {
                let &(file, test_file) = paths
                    .get(&anchor.file_occurrence_id)
                    .ok_or_else(|| native_error("missing sealed file"))?;
                if test_file {
                    roots.insert(id);
                }
                // Only published symbols have ordinals in this generation.
                if let Some(&ordinal) = ordinals.get(id) {
                    sources[file]
                        .2
                        .push(Chunk::new(ordinal, anchor.source_span)?);
                }
            }
        }
        drop(paths);
        let mut layout = Layout::new(snapshot.len(), symbols.len())?;
        for (file, (rank, source, chunks)) in sources.into_iter().enumerate() {
            control.checkpoint()?;
            layout.source(file, rank, source, &chunks, &metadata)?;
        }
        control.checkpoint()?;
        let declarations = Directory::seal(&layout, &metadata)?;
        drop(metadata);
        control.checkpoint()?;
        // Intern even non-published occurrences. Missing endpoints can still
        // distinguish otherwise identical reference sites during the join.
        let mut intern = |id| {
            let next = ordinals.len();
            *ordinals.entry(id).or_insert(next)
        };
        let site = |source, kind: RelationEdgeKindV1, span: SourceSpan| Site {
            source,
            kind: kind as u64,
            start: span.start_byte,
            end: span.end_byte,
        };
        let mut edges = Vec::with_capacity(sealed.edges().len());
        for edge in sealed.edges() {
            control.checkpoint()?;
            edges.push(RelationInput {
                site: site(intern(&edge.from_occurrence), edge.kind, edge.evidence_span),
                target: intern(&edge.to_occurrence),
                authority: match edge.authority {
                    EdgeAuthorityV1::SyntaxExact => 1,
                    EdgeAuthorityV1::NameResolved => 2,
                    EdgeAuthorityV1::CompilerOrLspResolved => 3,
                    EdgeAuthorityV1::DynamicObserved => 4,
                    EdgeAuthorityV1::HeuristicCandidate => 5,
                    EdgeAuthorityV1::UnknownUnsupported => 6,
                },
                role: match edge.kind {
                    RelationEdgeKindV1::Calls => 1,
                    RelationEdgeKindV1::Contains => 2,
                    RelationEdgeKindV1::Annotates => 3,
                    RelationEdgeKindV1::Uses
                    | RelationEdgeKindV1::TypeOf
                    | RelationEdgeKindV1::Returns
                    | RelationEdgeKindV1::Receives => 4,
                    RelationEdgeKindV1::Implements | RelationEdgeKindV1::Extends => 5,
                },
            });
            if edge.kind == RelationEdgeKindV1::Annotates && markers.contains(&edge.from_occurrence)
            {
                roots.insert(&edge.to_occurrence);
            }
        }
        let mut references = Vec::new();
        for (_, row) in sealed.unresolved_references() {
            control.checkpoint()?;
            references.push(site(
                intern(&row.from_occurrence),
                row.kind,
                row.evidence_span,
            ));
        }
        drop(ordinals);
        let (evidence, pending) = EvidenceTable::bind(symbols.len(), &edges, &references, control)?;
        drop((edges, references));
        let mut ids = Vec::new();
        let tests = if limited {
            for (id, symbol) in symbols.iter().enumerate() {
                control.checkpoint()?;
                if roots.contains(&symbol.occurrence) {
                    ids.push(id);
                }
            }
            TestRoots::Limited(OrdinalSet::new(symbols.len(), &ids)?)
        } else {
            let read = sealed.test_attribution_read();
            let evidence = read
                .evidence
                .as_ref()
                .ok_or_else(|| native_error("generation test attribution unavailable"))?;
            for record in &evidence.records {
                control.checkpoint()?;
                if matches!(
                    record.disposition,
                    GenerationTestJoinDispositionV1::Current { .. }
                ) {
                    ids.push(
                        symbols
                            .binary_search_by(|row| {
                                row.occurrence.cmp(&record.attribution.test_occurrence)
                            })
                            .map_err(|_| native_error("test attribution names a missing symbol"))?,
                    );
                }
            }
            TestRoots::Current(OrdinalSet::new(symbols.len(), &ids)?)
        };
        let summary = Summary {
            nodes: u32::try_from(symbols.len()).map_err(native_error)?,
            edges: u32::try_from(sealed.edges().len()).map_err(native_error)?,
            files: present,
            pending,
            indexed_languages: indexed_languages.into_iter().collect(),
        };
        Ok(Self {
            tests,
            sealed,
            layout,
            declarations,
            evidence,
            summary,
        })
    }

    pub(crate) fn retained_bytes(&self) -> u64 {
        self.sealed.retained_bytes().saturating_add(
            (self.layout.bytes()
                + self.declarations.bytes()
                + self.evidence.bytes()
                + self.tests.bytes()
                + self.summary.indexed_languages.capacity() * std::mem::size_of::<String>()
                + self
                    .summary
                    .indexed_languages
                    .iter()
                    .map(String::capacity)
                    .sum::<usize>()) as u64,
        )
    }

    pub(crate) fn location(&self, index: usize) -> Option<(&str, SourceSpan)> {
        let anchor = self.layout.anchor(index)?;
        Some((
            &self.sealed.snapshot().files[anchor.file()].logical_path,
            anchor.span(),
        ))
    }

    fn selectable(&self, index: usize) -> Option<&Anchor> {
        self.layout.anchor(index)
    }

    pub(crate) fn graph_inputs(&self) -> (&[u64], &[u8], &[Anchor]) {
        (
            self.evidence.pairs(),
            self.evidence.classes(),
            self.layout.anchor_slots(),
        )
    }

    pub(crate) fn reference_slots(&self) -> &[u64] {
        self.evidence.reference_slots()
    }

    pub(crate) fn relations(
        &self,
    ) -> impl Iterator<Item = (&CanonicalRelationEdgeV1, usize, usize)> {
        self.sealed
            .edges()
            .iter()
            .zip(self.evidence.endpoints())
            .filter_map(|(edge, (source, target))| Some((edge, source?, target?)))
    }

    pub(crate) fn unbound<'a>(
        &'a self,
        control: &'a Control,
    ) -> impl Iterator<Item = Result<(&'a CodeIndexUnresolvedReferenceV1, Option<usize>)>> {
        self.sealed
            .unresolved_references()
            .zip(self.evidence.references())
            .filter_map(move |((_, row), source)| {
                control
                    .checkpoint()
                    .map(|()| source.map(|id| (row, id)))
                    .transpose()
            })
    }

    pub(crate) fn ordinal(&self, id: &SymbolOccurrenceId) -> Option<usize> {
        self.sealed
            .symbols()
            .symbols
            .binary_search_by(|row| row.occurrence.cmp(id))
            .ok()
    }

    /// Files order first by the reader's locale rank, then by path.
    pub(crate) fn place(&self, node: Node) -> Option<(u32, &str)> {
        let file = match node {
            Node::File(file) => file,
            Node::Symbol(id) => self.layout.anchor(id)?.file(),
        };
        Some((
            self.layout.rank(file),
            &self.sealed.snapshot().files[file].logical_path,
        ))
    }

    pub(crate) fn declaration(&self, node: Node) -> Option<(SourceSpan, &str, &str)> {
        let Node::Symbol(id) = node else {
            return None;
        };
        let row = &self.sealed.symbols().symbols[id];
        Some((
            self.layout.anchor(id)?.span(),
            &row.qualified_name,
            &row.kind,
        ))
    }

    pub(crate) fn indexed_count(&self) -> u32 {
        self.summary.files
    }

    pub(crate) fn admitted(&self, path: &str) -> bool {
        self.file(path).is_some_and(|file| self.admitted_file(file))
    }

    pub(crate) fn admitted_file(&self, file: usize) -> bool {
        self.layout.admitted(file)
    }

    pub(crate) fn file_of(&self, symbol: usize) -> Option<usize> {
        Some(self.layout.anchor(symbol)?.file())
    }

    pub(crate) fn file(&self, path: &str) -> Option<usize> {
        self.sealed
            .snapshot()
            .files
            .binary_search_by(|row| row.logical_path.as_str().cmp(path))
            .ok()
    }

    // Accounting needs only ordinals inside the frontier. The public query
    // also returns boundary declarations, independently of the display limit.
    pub(crate) fn with_reached<T>(
        &self,
        query: &Query,
        control: &Control,
        accounting: bool,
        consume: impl FnOnce(Walk<'_>) -> Result<T>,
    ) -> Result<T> {
        // A route is searched from its end, where few declarations lead.
        let selector = query.to.as_ref().unwrap_or(&query.selector);
        self.with_candidates(
            selector,
            query.ranges.as_deref(),
            VISIT_LIMIT,
            control,
            |seeds, seeds_total| {
                let follow = if query.operation == Operation::Impact {
                    Follow::Dependencies
                } else {
                    Follow::Calls
                };
                let graph = Graph::collect(
                    self,
                    Direction::Incoming,
                    follow,
                    None,
                    GraphScope::Anchored,
                    control,
                )?;
                graph.with_rows(control, |rows| {
                    rows.with_walk(
                        seeds.iter().map(|&id| Node::Symbol(id as usize)),
                        query.depth,
                        VISIT_LIMIT,
                        Report::Reached {
                            accounting,
                            total: seeds_total,
                        },
                        control,
                        consume,
                    )
                })
            },
        )
    }

    pub(crate) fn reached(&self, query: &Query, control: &Control) -> Result<Vec<Reached>> {
        self.with_reached(query, control, false, |walk| {
            let mut rows = Vec::with_capacity(walk.visited().len());
            for (node, hop) in walk.visited() {
                control.checkpoint()?;
                let Node::Symbol(id) = node else { continue };
                let Some((path, _)) = self.location(id) else {
                    continue;
                };
                let row = &self.sealed.symbols().symbols[id];
                rows.push(Reached {
                    path: path.to_owned(),
                    name: row.simple_name.clone(),
                    qualified_name: row.qualified_name.clone(),
                    kind: row.kind.clone(),
                    visibility: row.visibility.clone(),
                    hop,
                });
            }
            Ok(rows)
        })
    }

    /// The first `limit` matching declarations in source order, and the total.
    pub(crate) fn with_candidates<T>(
        &self,
        selector: &Selector,
        ranges: Option<&[LineRange]>,
        limit: usize,
        control: &Control,
        consume: impl FnOnce(&mut [u32], usize) -> Result<T>,
    ) -> Result<T> {
        let path = selector.path.as_deref();
        let file = match path {
            Some(path) => {
                let Some(file) = self.file(path) else {
                    return consume(&mut [], 0);
                };
                u32::try_from(file).map_err(native_error)?
            }
            None => u32::MAX,
        };
        self.declarations.select(
            &self.sealed.symbols().symbols,
            selector.name.as_deref(),
            QueryWindow {
                file,
                line: selector.line.unwrap_or(0),
                limit,
                restricted: ranges.is_some(),
            },
            ranges.unwrap_or_default(),
            control,
            consume,
        )
    }
}

#[repr(u32)]
#[derive(Clone, Copy)]
enum Admission {
    File = 1,
    Declaration,
    Node,
    Relation,
    BeginGroup,
    Caller,
    MemberSite,
}

struct Render<'a, 'r> {
    index: &'a GenerationIndex,
    prepared: &'a Roster,
    query: &'a Query,
    control: &'a Control,
    limit: usize,
    result: &'r mut Selection,
    storage: &'r mut [u64],
}

impl<'a> Render<'a, '_> {
    fn decide(
        &mut self,
        action: Admission,
        id: u64,
        source: u64,
        target: u64,
        visible: u32,
    ) -> Result<u32> {
        // SAFETY: the active query lent this exclusive slice. Blood retains no pointer.
        blood::checked(unsafe {
            td_render(
                self.storage.as_mut_ptr(),
                self.storage.len(),
                action as u32,
                id,
                source,
                target,
                visible,
            )
        })
    }

    fn first(&mut self, action: Admission, id: u64) -> Result<bool> {
        match self.decide(action, id, 0, 0, 0)? {
            1 => Ok(false),
            2 => Ok(true),
            _ => Err(native_error("invalid Blood result membership")),
        }
    }

    fn add_file(&mut self, file: usize) -> Result<()> {
        if self.first(Admission::File, file as u64)? {
            self.result
                .files
                .push(facts::file(&self.index.sealed.snapshot().files[file])?);
        }
        Ok(())
    }

    fn identifier(&self, node: Node) -> String {
        let sealed = &self.index.sealed;
        match node {
            Node::Symbol(id) => sealed.symbols().symbols[id].occurrence.to_string(),
            Node::File(file) => format!("file:{}", sealed.snapshot().files[file].logical_path),
        }
    }

    // Supply one declaration without admitting it as a result node.
    fn cite(&mut self, id: usize) -> Result<()> {
        let anchor = self
            .index
            .selectable(id)
            .ok_or_else(|| native_error("missing symbol anchor"))?;
        if self.first(Admission::Declaration, id as u64)? {
            let symbol = self.symbol(id, anchor);
            self.result.symbols.push(symbol);
        }
        self.add_file(anchor.file())
    }

    fn visible(&self, node: Node) -> u32 {
        match node {
            Node::Symbol(id) => {
                u32::from(self.index.selectable(id).is_some_and(Anchor::renderable))
            }
            Node::File(_) => 1,
        }
    }

    fn emit(&mut self, node: Node) -> Result<()> {
        match node {
            Node::Symbol(id) => self.cite(id)?,
            Node::File(file) => self.add_file(file)?,
        }
        let id = self.identifier(node);
        self.result.nodes.push(id);
        Ok(())
    }

    fn add(&mut self, node: Node) -> Result<bool> {
        match self.decide(Admission::Node, node.key(), 0, 0, self.visible(node))? {
            1 => Ok(true),
            2 => {
                self.emit(node)?;
                Ok(true)
            }
            3 => {
                self.result.truncated = true;
                Ok(false)
            }
            _ => Err(native_error("invalid Blood node admission")),
        }
    }

    fn symbol(&self, index: usize, anchor: &Anchor) -> Symbol {
        let path = &self.index.sealed.snapshot().files[anchor.file()].logical_path;
        let row = &self.index.sealed.symbols().symbols[index];
        let mut symbol = facts::symbol(row, path, anchor.span(), false);
        symbol.signature = symbol
            .signature
            .filter(|value| value.encode_utf16().count() <= 2048);
        symbol
    }

    // Admit an edge together with both endpoints, so evidence is never orphaned.
    fn connect(&mut self, graph: &Graph<'_>, id: usize) -> Result<bool> {
        let edge = graph.edge(id);
        let visible = self.visible(edge.source) | (self.visible(edge.target) << 1);
        let outcome = self.decide(
            Admission::Relation,
            id as u64,
            edge.source.key(),
            edge.target.key(),
            visible,
        )?;
        if outcome & 4 != 0 {
            self.emit(edge.source)?;
        }
        if outcome & 8 != 0 {
            self.emit(edge.target)?;
        }
        match outcome & 3 {
            1 => return Ok(true),
            2 => (),
            3 => {
                self.result.truncated = true;
                return Ok(false);
            }
            _ => return Err(native_error("invalid Blood edge admission")),
        }
        let structural = |kind: &str, authority: &str, start: u64, name: Option<&str>| Relation {
            source: self.identifier(edge.source),
            target: self.identifier(edge.target),
            kind: kind.to_owned(),
            authority: authority.to_owned(),
            start_byte: start as u32,
            end_byte: start as u32,
            name: name.map(str::to_owned),
        };
        let relation = match edge.evidence {
            Evidence::Relation(row) => facts::relation(row)?,
            Evidence::Import {
                start,
                name,
                module,
                ..
            } => {
                let authority = if module {
                    "module_resolved"
                } else {
                    "name_resolved"
                };
                structural("imports", authority, start, name)
            }
            Evidence::Membership => structural("contains", "file_membership", 0, None),
        };
        self.result.relations.push(relation);
        Ok(true)
    }

    fn symbols(&mut self) -> Result<bool> {
        let selector = &self.query.selector;
        self.index
            .with_candidates(selector, None, self.limit, self.control, |ids, total| {
                self.result.truncated = total > self.limit;
                if let Some(file) = selector
                    .path
                    .as_ref()
                    .and_then(|path| self.index.file(path))
                {
                    self.add_file(file)?;
                }
                for &raw in ids.iter() {
                    let id = raw as usize;
                    self.add(Node::Symbol(id))?;
                }
                Ok(true)
            })
    }

    // Keep the uncapped count separate from the visible prefix. Withhold
    // unrenderable candidates so they cannot create a false unique match.
    fn resolve(&mut self, selector: &Selector, reply: &mut [usize; 2]) -> Result<bool> {
        self.index
            .with_candidates(selector, None, self.limit, self.control, |ids, total| {
                self.result.truncated |= total > self.limit;
                if !ids.iter().all(|&id| {
                    self.index
                        .selectable(id as usize)
                        .is_some_and(Anchor::renderable)
                }) {
                    return Ok(false);
                }
                self.result.candidates.clear();
                for &raw in ids.iter() {
                    let id = raw as usize;
                    self.cite(id)?;
                    let candidate = self.identifier(Node::Symbol(id));
                    self.result.candidates.push(candidate);
                }
                reply[0] = total;
                if total != 0 {
                    reply[1] = *ids
                        .first()
                        .ok_or_else(|| native_error("missing declaration prefix"))?
                        as usize;
                }
                Ok(true)
            })
    }

    fn collect(
        &self,
        direction: Direction,
        follow: Follow,
        near: Option<usize>,
    ) -> Result<Graph<'a>> {
        let index = self.index;
        Graph::collect(
            index,
            direction,
            follow,
            near,
            GraphScope::Anchored,
            self.control,
        )
    }

    fn related(&mut self, id: usize, mode: usize) -> Result<bool> {
        let depth = self.query.depth;
        self.add(Node::Symbol(id))?;
        let (direction, follow) = match mode {
            1 | 9 => (Direction::Incoming, Follow::Calls),
            5 => (Direction::Outgoing, Follow::Calls),
            2 => (Direction::Incoming, Follow::Dependencies),
            3 => (Direction::Incoming, Follow::References(id)),
            _ => return Err(native_error("invalid Blood traversal mode")),
        };
        let mut graph = self.collect(direction, follow, (depth == 1).then_some(id))?;
        if follow != Follow::Calls {
            self.add_imports(&mut graph, follow == Follow::Dependencies)?;
        }
        if mode == 9 {
            graph.with_rows(self.control, |rows| self.group(rows, id, false))?;
        } else {
            let report = if follow == Follow::Dependencies {
                Report::Dependencies
            } else {
                Report::Edges
            };
            graph.with_rows(self.control, |rows| {
                rows.with_walk(
                    [Node::Symbol(id)],
                    depth,
                    VISIT_LIMIT,
                    report,
                    self.control,
                    |walk| {
                        self.result.truncated |= walk.truncated;
                        for &edge in walk.edges {
                            self.connect(&graph, edge)?;
                        }
                        Ok(())
                    },
                )
            })?;
            if let Some(edge) = graph.membership() {
                self.connect(&graph, edge)?;
            }
        }
        Ok(true)
    }

    fn group(&mut self, rows: &mut Rows<'_, 'a>, id: usize, direct: bool) -> Result<()> {
        let seed = Node::Symbol(id);
        let graph = rows.graph;
        rows.with_walk(
            [seed],
            self.query.depth,
            VISIT_LIMIT,
            Report::Tests(self.index.tests.routes()),
            self.control,
            |walk| {
                self.result.truncated |= walk.truncated;
                let mut group = SymbolGroup {
                    symbol: self.identifier(seed),
                    callers: Vec::new(),
                    tests: Vec::new(),
                };
                if direct {
                    if self.decide(Admission::BeginGroup, 0, 0, 0, 0)? != 1 {
                        return Err(native_error("invalid Blood caller group"));
                    }
                    for &edge in walk.direct {
                        let Edge {
                            source, evidence, ..
                        } = graph.edge(edge);
                        if matches!(evidence, Evidence::Relation(_))
                            && self.connect(graph, edge)?
                            && self.first(Admission::Caller, source.key())?
                        {
                            group.callers.push(self.identifier(source));
                        }
                    }
                }
                for (node, route) in walk.routes() {
                    let mut complete = true;
                    for &edge in route {
                        complete = self.connect(graph, edge)?;
                        if !complete {
                            break;
                        }
                    }
                    if complete {
                        group.tests.push(self.identifier(node));
                    }
                }
                self.result
                    .symbol_groups
                    .get_or_insert_with(Vec::new)
                    .push(group);
                Ok(())
            },
        )
    }

    fn affected(&mut self, group_limit: usize) -> Result<bool> {
        let selector = &self.query.selector;
        let limit = self.limit.min(group_limit);
        self.index.with_candidates(
            selector,
            self.query.ranges.as_deref(),
            limit,
            self.control,
            |ids, total| {
                self.result.truncated = total > limit;
                if let Some(file) = selector
                    .path
                    .as_ref()
                    .and_then(|path| self.index.file(path))
                {
                    self.add_file(file)?;
                }
                let mut graph = self.collect(Direction::Incoming, Follow::Calls, None)?;
                self.add_imports(&mut graph, false)?;
                graph.with_rows(self.control, |rows| {
                    groups(ids, |action, id| {
                        match action {
                            GroupAction::Admit => return self.add(Node::Symbol(id)),
                            GroupAction::Callers => self.group(rows, id, true)?,
                            GroupAction::Imports => {
                                for edge in rows.at(Node::Symbol(id)) {
                                    if matches!(graph.edge(edge).evidence, Evidence::Import { .. })
                                    {
                                        self.connect(&graph, edge)?;
                                    }
                                }
                            }
                        }
                        Ok(true)
                    })?;
                    Ok(true)
                })
            },
        )
    }

    fn path(&mut self, from: usize, to: usize) -> Result<bool> {
        let mut search = PathSearch::default();
        let ends = [from, to];
        self.result.candidates = ends
            .iter()
            .map(|&id| self.identifier(Node::Symbol(id)))
            .collect();
        let (seed, stop) = (Node::Symbol(from), Node::Symbol(to));
        let graph = self.collect(Direction::Outgoing, Follow::Calls, None)?;
        graph.with_rows(self.control, |rows| {
            rows.with_walk(
                [seed],
                self.query.depth,
                VISIT_LIMIT,
                Report::To(stop),
                self.control,
                |walk| {
                    search.visited_symbols = u32::try_from(walk.count).map_err(native_error)?;
                    search.walk_truncated = walk.truncated;
                    self.result.truncated |= walk.truncated;
                    if let Some((_, route)) = walk.routes().next() {
                        // Never split a route to fit the requested bounds.
                        if !self.add(seed)? {
                            return Ok(false);
                        }
                        for &edge in route {
                            if !self.connect(&graph, edge)? {
                                return Ok(false);
                            }
                        }
                        search.found = true;
                    }
                    self.result.path_search = Some(search);
                    Ok(true)
                },
            )
        })
    }

    fn member_calls(&mut self, id: usize, members: bool) -> Result<()> {
        let (index, control) = (self.index, self.control);
        let symbols = &index.sealed.symbols().symbols;
        let selected = &symbols[id];
        if selected.kind != "method" || !members {
            return Ok(());
        }
        let mut calls = MemberCalls {
            sources: Vec::new(),
            same_name_count: 0,
            incomplete_sources: Vec::new(),
            truncated: false,
        };
        for (ordinal, row) in symbols.iter().enumerate() {
            control.checkpoint()?;
            if row.kind == selected.kind
                && row.simple_name == selected.simple_name
                && index.selectable(ordinal).is_some()
            {
                calls.same_name_count += 1;
            }
        }
        let Some((exact, suffix)) = &self.query.member else {
            self.result.member_calls = Some(calls);
            return Ok(());
        };
        for (ordinal, row) in index.unbound(control).enumerate() {
            let (row, source) = row?;
            if row.kind != RelationEdgeKindV1::Calls
                || (row.reference_name != *exact && !row.reference_name.ends_with(suffix))
                || row.reference_name.encode_utf16().count() > 512
            {
                continue;
            }
            if let Some(source) = source
                && let Some(anchor) = index.selectable(source)
                && anchor.has_site(row.evidence_span)
            {
                match self.decide(
                    Admission::MemberSite,
                    ordinal as u64,
                    Node::Symbol(source).key(),
                    0,
                    0,
                )? {
                    1 => (),
                    2 => {
                        calls.sources.push(self.symbol(source, anchor));
                        self.add_file(anchor.file())?;
                    }
                    3 => {
                        calls.truncated = true;
                        break;
                    }
                    _ => return Err(native_error("invalid Blood member evidence")),
                }
            }
        }
        self.result.member_calls = Some(calls);
        Ok(())
    }
}
