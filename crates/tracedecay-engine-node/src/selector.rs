//! Bounded project-code reads over the retained sealed generation.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::chunks::CodeIndexUnresolvedReferenceV1;
use tracedecay_code_index::extract::{ParseOutcomeV1, is_declaration_kind};
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_code_index::production::{
    CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1,
};
use tracedecay_code_index::test_attribution::GenerationTestJoinDispositionV1;
use tracedecay_code_index::{ImportNamespaceV1, is_test_file, is_test_marker};
use tracedecay_domain::{
    RelationEdgeKindV1, SnapshotFileDispositionV1, SourceSpan, SymbolOccurrenceId,
};

use crate::capture::PreparedFile;
use crate::declarations::{Directory, Positioned, QueryWindow};
use crate::facts::{self, File, Reference, Relation, Symbol};
use crate::traversal::{Direction, Edge, Evidence, Follow, Graph, Node, Routes, Rows};
use crate::{Control, blood::Attribution, native_error, production_error};

const VISIT_LIMIT: usize = 2000;
const MEMBER_CALL_LIMIT: usize = 200;
const GROUP_LIMIT: usize = 20;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Operation {
    Status,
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

struct Source<'a> {
    bytes: &'a [u8],
    lines: Vec<usize>,
}

impl Source<'_> {
    fn site(&self, row: &LineageSymbolRecordV1, span: SourceSpan) -> Option<Site> {
        let first = *self.lines.get(row.start_line as usize)?;
        let last = *self
            .lines
            .get((row.start_line + row.line_span).checked_sub(1)? as usize)?;
        let after_last = self
            .lines
            .get((row.start_line + row.line_span) as usize)
            .copied();
        let mut start = first.max(span.start_byte as usize);
        let mut end = after_last
            .unwrap_or(self.bytes.len())
            .min(span.end_byte as usize);
        let space = |byte| matches!(byte, b' ' | 9..=13);
        while start < end && space(*self.bytes.get(start)?) {
            start += 1;
        }
        while end > start && space(*self.bytes.get(end - 1)?) {
            end -= 1;
        }
        if start >= end
            || start
                >= *self
                    .lines
                    .get(row.start_line as usize + 1)
                    .unwrap_or(&usize::MAX)
            || end < last
            || after_last.is_some_and(|line| end >= line)
            || row.simple_name.encode_utf16().count() > 512
            || row.qualified_name.encode_utf16().count() > 2048
        {
            return None;
        }
        Some(Site { start, after_last })
    }
}

struct Site {
    start: usize,
    after_last: Option<usize>,
}

struct AnchoredSymbol {
    file: usize,
    span: SourceSpan,
    // Absent when the declaration cannot be rendered.
    site: Option<Site>,
}

impl AnchoredSymbol {
    fn renderable(&self) -> bool {
        self.site.is_some()
    }

    fn has_site(&self, span: SourceSpan) -> bool {
        let Some(Site { start, after_last }) = self.site else {
            return false;
        };
        span.start_byte > self.span.start_byte
            && span.end_byte < self.span.end_byte
            && span.start_byte as usize > start
            && after_last.is_none_or(|end| (span.start_byte as usize) < end)
    }
}

pub(crate) struct GenerationIndex {
    // Keep file, symbol and reference ordinals with the generation they address.
    pub(crate) sealed: CodeIndexPublishedGenerationV1,
    pub(crate) tests: TestRoots,
    files: Vec<(u32, bool)>,
    anchors: Vec<Option<AnchoredSymbol>>,
    declarations: Directory,
    bound: Vec<bool>,
    summary: Summary,
}

pub(crate) enum TestRoots {
    Current(Attribution),
    Limited(Attribution),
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

    fn routes(&self) -> &[u64] {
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
        prepared: &BTreeMap<String, PreparedFile>,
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
        let mut files = Vec::with_capacity(snapshot.len());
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
                let mut lines = vec![0];
                lines.extend(
                    bytes
                        .iter()
                        .enumerate()
                        .filter_map(|(i, b)| (*b == b'\n').then_some(i + 1)),
                );
                source = Some(Source { bytes, lines });
            }
            files.push((view.rank, source.is_some()));
            sources.push(source);
        }
        let mut spans = HashMap::new();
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
                let (_, span) = spans.entry(id).or_insert((file, anchor.source_span));
                span.start_byte = span.start_byte.min(anchor.source_span.start_byte);
                span.end_byte = span.end_byte.max(anchor.source_span.end_byte);
            }
        }
        let symbols = &sealed.symbols().symbols;
        let mut anchors = Vec::with_capacity(symbols.len());
        let mut markers = HashSet::new();
        for symbol in symbols {
            control.checkpoint()?;
            if limited && is_test_marker(symbol) {
                markers.insert(&symbol.occurrence);
            }
            anchors.push(spans.get(&symbol.occurrence).map(|&(file, span)| {
                AnchoredSymbol {
                    file,
                    span,
                    site: sources[file]
                        .as_ref()
                        .and_then(|source| source.site(symbol, span)),
                }
            }));
        }
        // Release per-line source offsets before allocating the edge index.
        drop(sources);
        drop(spans);
        drop(paths);
        let mut positions = Vec::new();
        for (id, (row, anchor)) in symbols.iter().zip(&anchors).enumerate() {
            control.checkpoint()?;
            if let Some(anchor) = anchor
                && is_declaration_kind(&row.kind)
            {
                positions.push(Positioned::new(
                    id,
                    row,
                    anchor.file,
                    files[anchor.file].0,
                    anchor.span.start_byte,
                )?);
            }
        }
        let declarations = Directory::seal(positions)?;
        control.checkpoint()?;
        let mut bound_keys = HashSet::new();
        for edge in sealed.edges() {
            control.checkpoint()?;
            bound_keys.insert((&edge.from_occurrence, edge.kind, edge.evidence_span));
            if edge.kind == RelationEdgeKindV1::Annotates && markers.contains(&edge.from_occurrence)
            {
                roots.insert(&edge.to_occurrence);
            }
        }
        let mut pending = 0;
        let mut bound = Vec::new();
        for (_, row) in sealed.unresolved_references() {
            control.checkpoint()?;
            let is_bound =
                bound_keys.contains(&(&row.from_occurrence, row.kind, row.evidence_span));
            pending += u32::from(!is_bound);
            bound.push(is_bound);
        }
        drop(bound_keys);
        let mut ids = Vec::new();
        let tests = if limited {
            for (id, symbol) in symbols.iter().enumerate() {
                control.checkpoint()?;
                if roots.contains(&symbol.occurrence) {
                    ids.push(id);
                }
            }
            TestRoots::Limited(Attribution::new(symbols.len(), &ids)?)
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
            TestRoots::Current(Attribution::new(symbols.len(), &ids)?)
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
            files,
            anchors,
            declarations,
            bound,
            summary,
        })
    }

    pub(crate) fn retained_bytes(&self) -> u64 {
        self.sealed.retained_bytes().saturating_add(
            (self.files.capacity() * std::mem::size_of::<(u32, bool)>()
                + self.anchors.capacity() * std::mem::size_of::<Option<AnchoredSymbol>>()
                + self.declarations.bytes()
                + self.bound.capacity()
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
        let anchor = self.anchors[index].as_ref()?;
        Some((
            &self.sealed.snapshot().files[anchor.file].logical_path,
            anchor.span,
        ))
    }

    fn selectable(&self, index: usize) -> Option<&AnchoredSymbol> {
        self.anchors[index].as_ref()
    }

    pub(crate) fn unbound<'a>(
        &'a self,
        control: &'a Control,
    ) -> impl Iterator<Item = Result<&'a CodeIndexUnresolvedReferenceV1>> {
        self.sealed
            .unresolved_references()
            .zip(&self.bound)
            .filter_map(move |((_, row), &bound)| {
                control
                    .checkpoint()
                    .map(|()| (!bound).then_some(row))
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
            Node::Symbol(id) => self.anchors[id].as_ref()?.file,
        };
        Some((
            self.files[file].0,
            &self.sealed.snapshot().files[file].logical_path,
        ))
    }

    pub(crate) fn declaration(&self, node: Node) -> Option<(SourceSpan, &str, &str)> {
        let Node::Symbol(id) = node else {
            return None;
        };
        let row = &self.sealed.symbols().symbols[id];
        Some((
            self.anchors[id].as_ref()?.span,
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
        self.files[file].1
    }

    pub(crate) fn file_of(&self, symbol: usize) -> Option<usize> {
        Some(self.anchors[symbol].as_ref()?.file)
    }

    pub(crate) fn file(&self, path: &str) -> Option<usize> {
        self.sealed
            .snapshot()
            .files
            .iter()
            .position(|row| row.logical_path == path)
    }

    pub(crate) fn select(
        &self,
        prepared: &BTreeMap<String, PreparedFile>,
        query: &Query,
        control: &Control,
    ) -> Result<Selection> {
        let mut render = Render {
            index: self,
            prepared,
            query,
            control,
            limit: query.limit,
            result: Selection::empty(self.summary.clone(), query.operation),
            rows: HashSet::new(),
            ids: HashSet::new(),
            edges: HashSet::new(),
            paths: HashSet::new(),
        };
        if query.operation == Operation::Status {
            return Ok(render.result);
        }
        let admitted = |selector: &Selector| {
            selector
                .path
                .as_ref()
                .is_none_or(|path| self.admitted(path))
        };
        // Reachability is unknown, not empty, once attribution was skipped.
        if !self.files.iter().any(|&(_, admitted)| admitted)
            || !admitted(&query.selector)
            || !query.to.as_ref().is_none_or(admitted)
            || query.operation == Operation::Tests && self.tests.limited()
        {
            return Ok(render.result);
        }
        let complete = match query.operation {
            Operation::Status => true,
            Operation::Symbols => render.symbols()?,
            Operation::Affected => render.affected()?,
            Operation::Path => render.path()?,
            Operation::Callers
            | Operation::Callees
            | Operation::References
            | Operation::Impact
            | Operation::Tests => render.related()?,
        };
        if !complete {
            render.result.state = "unavailable".to_owned();
        }
        Ok(render.result)
    }

    /// Every declaration a query's walk arrives at, starting declarations
    /// included. An answer shows at most 200 rows, and the next names to look
    /// for must not depend on which ones fit.
    /// Each comes with its ordinal. Also says whether the walk stopped at its limit.
    #[allow(clippy::type_complexity)]
    pub(crate) fn reached(
        &self,
        query: &Query,
        control: &Control,
    ) -> Result<(Vec<(usize, Reached)>, bool)> {
        // A route is searched from its end, where few declarations lead.
        let selector = query.to.as_ref().unwrap_or(&query.selector);
        let (seeds, seeds_total) =
            self.candidates(selector, query.ranges.as_deref(), VISIT_LIMIT, control)?;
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
            |id| self.selectable(id).is_some(),
            control,
        )?;
        let walk = graph.with_rows(control, |rows| {
            rows.walk(
                seeds.into_iter().map(Node::Symbol),
                follow,
                query.depth,
                VISIT_LIMIT,
                Routes::None,
                control,
            )
        })?;
        let mut rows = Vec::with_capacity(walk.visited.len());
        for &(node, hop) in &walk.visited {
            control.checkpoint()?;
            let Node::Symbol(id) = node else { continue };
            let Some((path, _)) = self.location(id) else {
                continue;
            };
            let row = &self.sealed.symbols().symbols[id];
            rows.push((
                id,
                Reached {
                    path: path.to_owned(),
                    name: row.simple_name.clone(),
                    qualified_name: row.qualified_name.clone(),
                    kind: row.kind.clone(),
                    visibility: row.visibility.clone(),
                    hop,
                },
            ));
        }
        Ok((rows, walk.truncated || seeds_total > VISIT_LIMIT))
    }

    /// The first `limit` matching declarations in source order, and the total.
    fn candidates(
        &self,
        selector: &Selector,
        ranges: Option<&[LineRange]>,
        limit: usize,
        control: &Control,
    ) -> Result<(Vec<usize>, usize)> {
        self.declaration_matches(
            selector.path.as_deref(),
            selector.name.as_deref(),
            selector.line,
            ranges,
            limit,
            control,
        )
    }

    pub(crate) fn declaration_matches(
        &self,
        path: Option<&str>,
        name: Option<&str>,
        line: Option<u32>,
        ranges: Option<&[LineRange]>,
        limit: usize,
        control: &Control,
    ) -> Result<(Vec<usize>, usize)> {
        let file = match path {
            Some(path) => {
                let Some(file) = self.file(path) else {
                    return Ok((Vec::new(), 0));
                };
                u32::try_from(file).map_err(native_error)?
            }
            None => u32::MAX,
        };
        self.declarations.select(
            &self.sealed.symbols().symbols,
            name,
            QueryWindow {
                file,
                line: line.unwrap_or(0),
                limit,
                restricted: ranges.is_some(),
            },
            ranges.unwrap_or_default(),
            control,
        )
    }
}

struct Render<'a> {
    index: &'a GenerationIndex,
    prepared: &'a BTreeMap<String, PreparedFile>,
    query: &'a Query,
    control: &'a Control,
    limit: usize,
    result: Selection,
    rows: HashSet<usize>,
    ids: HashSet<Node>,
    // Admitted graph edges, so overlapping routes share one relation.
    edges: HashSet<usize>,
    paths: HashSet<usize>,
}

impl<'a> Render<'a> {
    fn add_file(&mut self, file: usize) -> Result<()> {
        if self.paths.insert(file) {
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
        if self.rows.insert(id) {
            let symbol = self.symbol(id, anchor);
            self.result.symbols.push(symbol);
        }
        self.add_file(anchor.file)
    }

    fn add(&mut self, node: Node) -> Result<bool> {
        if self.ids.contains(&node) {
            return Ok(true);
        }
        let renderable = match node {
            Node::Symbol(id) => self
                .index
                .selectable(id)
                .is_some_and(AnchoredSymbol::renderable),
            Node::File(_) => true,
        };
        if self.ids.len() >= self.limit || !renderable {
            self.result.truncated = true;
            return Ok(false);
        }
        match node {
            Node::Symbol(id) => self.cite(id)?,
            Node::File(file) => self.add_file(file)?,
        }
        self.ids.insert(node);
        let id = self.identifier(node);
        self.result.nodes.push(id);
        Ok(true)
    }

    fn symbol(&self, index: usize, anchor: &AnchoredSymbol) -> Symbol {
        let path = &self.index.sealed.snapshot().files[anchor.file].logical_path;
        let row = &self.index.sealed.symbols().symbols[index];
        let mut symbol = facts::symbol(row, path, anchor.span, false);
        symbol.signature = symbol
            .signature
            .filter(|value| value.encode_utf16().count() <= 2048);
        symbol
    }

    // Admit an edge together with both endpoints, so evidence is never orphaned.
    fn connect(&mut self, graph: &Graph<'_>, id: usize) -> Result<bool> {
        if self.edges.contains(&id) {
            return Ok(true);
        }
        if self.result.relations.len() >= self.limit {
            self.result.truncated = true;
            return Ok(false);
        }
        let edge = graph.edge(id);
        if !self.add(edge.source)? || !self.add(edge.target)? {
            return Ok(false);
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
        self.edges.insert(id);
        Ok(true)
    }

    fn symbols(&mut self) -> Result<bool> {
        let selector = &self.query.selector;
        let (ids, total) = self
            .index
            .candidates(selector, None, self.limit, self.control)?;
        self.result.state = "not-required".to_owned();
        self.result.truncated = total > self.limit;
        if let Some(file) = selector
            .path
            .as_ref()
            .and_then(|path| self.index.file(path))
        {
            self.add_file(file)?;
        }
        for id in ids {
            self.add(Node::Symbol(id))?;
        }
        Ok(true)
    }

    /// Resolve one selector. `None` withholds the answer because a candidate
    /// cannot be displayed, and dropping it could make the selector look unique.
    fn resolve(&mut self, selector: &Selector) -> Result<Option<Option<usize>>> {
        let (ids, total) = self
            .index
            .candidates(selector, None, self.limit, self.control)?;
        self.result.truncated |= total > self.limit;
        if !ids.iter().all(|&id| {
            self.index
                .selectable(id)
                .is_some_and(AnchoredSymbol::renderable)
        }) {
            return Ok(None);
        }
        self.result.candidates.clear();
        for &id in &ids {
            self.cite(id)?;
            let candidate = self.identifier(Node::Symbol(id));
            self.result.candidates.push(candidate);
        }
        self.result.state = match total {
            0 => "not-found",
            1 => "matched",
            _ => "ambiguous",
        }
        .to_owned();
        Ok(Some(if total == 1 {
            ids.first().copied()
        } else {
            None
        }))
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
            |id| index.selectable(id).is_some(),
            self.control,
        )
    }

    // An importing file is evidence of a dependency, never a caller.
    fn add_imports(&mut self, graph: &mut Graph<'a>, modules: bool) -> Result<()> {
        let index = self.index;
        let files = index
            .sealed
            .snapshot()
            .files
            .iter()
            .enumerate()
            .filter(|(id, _)| index.files[*id].1)
            .map(|(id, row)| (row.logical_path.as_str(), id))
            .collect::<HashMap<_, _>>();
        let short = |name: &&str| name.encode_utf16().count() <= 512;
        // A file that only forwards names uses none of them itself. Whoever
        // imports one through it has an edge to the declaration.
        let mut uses = index
            .anchors
            .iter()
            .flatten()
            .map(|anchor| anchor.file)
            .collect::<HashSet<_>>();
        uses.extend(
            index
                .sealed
                .imports()
                .iter()
                .filter(|row| !row.is_public)
                .filter_map(|row| files.get(row.logical_path.as_str())),
        );
        let mut statements = HashSet::new();
        for import in facts::imports(index, self.prepared, true, self.control)? {
            let import = import?;
            self.result.unresolved_imports |= import.target_path.is_none();
            let row = import.row;
            let Some(&source) = files.get(row.logical_path.as_str()) else {
                continue;
            };
            let name = row.imported_name.as_deref().filter(short);
            if let Some(target) = import
                .target_symbol
                .as_ref()
                .and_then(|id| index.ordinal(id))
                && index.selectable(target).is_some()
                && name.is_some_and(|name| !name.is_empty())
            {
                graph.insert(Edge {
                    source: Node::File(source),
                    target: Node::Symbol(target),
                    evidence: Evidence::Import {
                        start: row.span.start_byte,
                        name,
                        module: false,
                        forwards: row.is_public || row.namespace == ImportNamespaceV1::Type,
                    },
                });
            }
            if modules
                && let Some(statement) = import.statement
                && statements.insert((source, statement.start_byte))
                && let Some(&target) = import.target_path.and_then(|path| files.get(path))
                && target != source
                && uses.contains(&target)
            {
                graph.insert(Edge {
                    source: Node::File(source),
                    target: Node::File(target),
                    evidence: Evidence::Import {
                        start: statement.start_byte,
                        name: Some(row.module_specifier.as_str()).filter(short),
                        module: true,
                        forwards: false,
                    },
                });
            }
        }
        Ok(())
    }

    fn related(&mut self) -> Result<bool> {
        let (operation, depth) = (self.query.operation, self.query.depth);
        let id = match self.resolve(&self.query.selector)? {
            None => return Ok(false),
            Some(None) => return Ok(true),
            Some(Some(id)) => id,
        };
        self.add(Node::Symbol(id))?;
        let (direction, follow) = match operation {
            Operation::Callees => (Direction::Outgoing, Follow::Calls),
            Operation::References => (Direction::Incoming, Follow::Everything),
            Operation::Impact => (Direction::Incoming, Follow::Dependencies),
            _ => (Direction::Incoming, Follow::Calls),
        };
        let mut graph = self.collect(direction, follow, (depth == 1).then_some(id))?;
        if matches!(operation, Operation::References | Operation::Impact) {
            self.add_imports(&mut graph, operation == Operation::Impact)?;
        }
        if operation == Operation::Tests {
            graph.with_rows(self.control, |rows| self.group(rows, id, false))?;
        } else {
            let (walk, contained) = graph.with_rows(self.control, |rows| {
                let walk = rows.walk(
                    [Node::Symbol(id)],
                    follow,
                    depth,
                    VISIT_LIMIT,
                    Routes::None,
                    self.control,
                )?;
                let contained = operation == Operation::References
                    && rows.at(Node::Symbol(id)).any(|edge| {
                        matches!(graph.edge(edge).evidence, Evidence::Relation(row)
                        if row.kind == RelationEdgeKindV1::Contains)
                    });
                Ok((walk, contained))
            })?;
            self.result.truncated |= walk.truncated;
            // A file that imports the module may never use the declaration, so
            // it takes room only after the uses.
            let module = |edge: &usize| {
                matches!(
                    graph.edge(*edge).evidence,
                    Evidence::Import { module: true, .. }
                )
            };
            let edges = if operation == Operation::Impact {
                self.top_level(&graph, id, walk.edges)
            } else {
                walk.edges
            };
            let (modules, uses): (Vec<_>, Vec<_>) = edges.into_iter().partition(module);
            for edge in uses.into_iter().chain(modules) {
                self.connect(&graph, edge)?;
            }
            if operation == Operation::References && !contained {
                self.membership(&mut graph, id)?;
            }
        }
        self.references(id)?;
        Ok(true)
    }

    /// Drops imports of a whole file whose own top level does not depend on the
    /// declaration. When only a function in that file uses it, whoever imports
    /// the file for something else does not depend on it.
    fn top_level(&self, graph: &Graph<'a>, id: usize, edges: Vec<usize>) -> Vec<usize> {
        let used_within = edges
            .iter()
            .filter_map(|&edge| {
                let Edge {
                    source: Node::Symbol(source),
                    target,
                    ..
                } = graph.edge(edge)
                else {
                    return None;
                };
                Some((self.index.file_of(source)?, target))
            })
            .collect::<HashSet<_>>();
        let mut kept = HashSet::from([Node::Symbol(id)]);
        let mut open = HashSet::new();
        // The walk lists an edge only after the one that reached its target.
        edges
            .into_iter()
            .filter(|&edge| {
                let Edge {
                    source,
                    target,
                    evidence,
                } = graph.edge(edge);
                let (module, forwards) = match evidence {
                    Evidence::Import {
                        module, forwards, ..
                    } => (module, forwards),
                    _ => (false, false),
                };
                if !kept.contains(&target) || module && !open.contains(&target) {
                    return false;
                }
                kept.insert(source);
                // A lazy import of its own module says nothing about its top level.
                // Nor does a re-export: whoever imports the name through it has an
                // edge to the declaration. An import of a type runs nothing.
                let own = |file| match target {
                    Node::File(target) => target == file,
                    Node::Symbol(target) => self.index.file_of(target) == Some(file),
                };
                if let Node::File(file) = source
                    && !own(file)
                    && !forwards
                    && (module || !used_within.contains(&(file, target)))
                {
                    open.insert(source);
                }
                true
            })
            .collect()
    }

    // A top-level declaration has no containing symbol. Its file is the place
    // that holds it.
    fn membership(&mut self, graph: &mut Graph<'a>, id: usize) -> Result<()> {
        let Some(anchor) = self.index.selectable(id) else {
            return Ok(());
        };
        let edge = graph.insert(Edge {
            source: Node::File(anchor.file),
            target: Node::Symbol(id),
            evidence: Evidence::Membership,
        });
        self.connect(graph, edge)?;
        Ok(())
    }

    fn group(&mut self, rows: &mut Rows<'_, 'a>, id: usize, direct: bool) -> Result<()> {
        let seed = Node::Symbol(id);
        let graph = rows.graph;
        let walk = rows.walk(
            [seed],
            Follow::Calls,
            self.query.depth,
            VISIT_LIMIT,
            Routes::Tests(self.index.tests.routes()),
            self.control,
        )?;
        self.result.truncated |= walk.truncated;
        let mut group = SymbolGroup {
            symbol: self.identifier(seed),
            callers: Vec::new(),
            tests: Vec::new(),
        };
        if direct {
            let mut callers = HashSet::new();
            for edge in rows.at(seed) {
                let Edge {
                    source, evidence, ..
                } = graph.edge(edge);
                if matches!(evidence, Evidence::Relation(_))
                    && self.connect(graph, edge)?
                    && callers.insert(source)
                {
                    group.callers.push(self.identifier(source));
                }
            }
        }
        for (node, route) in walk.routes {
            let mut complete = true;
            for edge in route {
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
    }

    fn affected(&mut self) -> Result<bool> {
        let selector = &self.query.selector;
        let limit = self.limit.min(GROUP_LIMIT);
        let (ids, total) =
            self.index
                .candidates(selector, self.query.ranges.as_deref(), limit, self.control)?;
        self.result.state = "not-required".to_owned();
        self.result.truncated = total > limit;
        if let Some(file) = selector
            .path
            .as_ref()
            .and_then(|path| self.index.file(path))
        {
            self.add_file(file)?;
        }
        let mut selected = Vec::with_capacity(ids.len());
        for id in ids {
            if self.add(Node::Symbol(id))? {
                selected.push(id);
            }
        }
        let mut graph = self.collect(Direction::Incoming, Follow::Calls, None)?;
        self.add_imports(&mut graph, false)?;
        graph.with_rows(self.control, |rows| {
            for &id in &selected {
                self.group(rows, id, true)?;
            }
            // Keep import context separate from the direct caller and test lists.
            for id in selected {
                for edge in rows.at(Node::Symbol(id)) {
                    if matches!(graph.edge(edge).evidence, Evidence::Import { .. }) {
                        self.connect(&graph, edge)?;
                    }
                }
            }
            Ok(true)
        })
    }

    fn path(&mut self) -> Result<bool> {
        let to = self
            .query
            .to
            .as_ref()
            .ok_or_else(|| native_error("missing path destination"))?;
        let mut search = PathSearch {
            found: false,
            visited_symbols: 0,
            walk_truncated: false,
            unresolved_endpoint: None,
        };
        let mut ends = Vec::with_capacity(2);
        for (endpoint, selector) in [("from", &self.query.selector), ("to", to)] {
            let Some(selected) = self.resolve(selector)? else {
                return Ok(false);
            };
            let Some(id) = selected else {
                search.unresolved_endpoint = Some(endpoint.to_owned());
                break;
            };
            ends.push(id);
        }
        if let &[from, to] = ends.as_slice() {
            self.result.candidates = ends
                .iter()
                .map(|&id| self.identifier(Node::Symbol(id)))
                .collect();
            let (seed, stop) = (Node::Symbol(from), Node::Symbol(to));
            let graph = self.collect(Direction::Outgoing, Follow::Calls, None)?;
            let walk = graph.with_rows(self.control, |rows| {
                rows.walk(
                    [seed],
                    Follow::Calls,
                    self.query.depth,
                    VISIT_LIMIT,
                    Routes::To(stop),
                    self.control,
                )
            })?;
            search.visited_symbols = u32::try_from(walk.visited.len()).map_err(native_error)?;
            search.walk_truncated = walk.truncated;
            self.result.truncated |= walk.truncated;
            if let Some((_, route)) = walk.routes.into_iter().next() {
                // Never split a route to fit the requested bounds.
                if !self.add(seed)? {
                    return Ok(false);
                }
                for edge in route {
                    if !self.connect(&graph, edge)? {
                        return Ok(false);
                    }
                }
                search.found = true;
            }
        }
        self.result.path_search = Some(search);
        Ok(true)
    }

    fn member_calls(&mut self, id: usize) -> Result<(HashSet<usize>, HashSet<usize>)> {
        let (index, control) = (self.index, self.control);
        let symbols = &index.sealed.symbols().symbols;
        let selected = &symbols[id];
        let mut sources = HashSet::new();
        let mut sites = HashSet::new();
        if selected.kind != "method"
            || !matches!(
                self.query.operation,
                Operation::Callers | Operation::References
            )
        {
            return Ok((sources, sites));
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
            return Ok((sources, sites));
        };
        for (ordinal, row) in index.unbound(control).enumerate() {
            let row = row?;
            if row.kind != RelationEdgeKindV1::Calls
                || (row.reference_name != *exact && !row.reference_name.ends_with(suffix))
                || row.reference_name.encode_utf16().count() > 512
            {
                continue;
            }
            if let Some(source) = index.ordinal(&row.from_occurrence)
                && let Some(anchor) = index.selectable(source)
                && anchor.has_site(row.evidence_span)
            {
                if sites.len() == MEMBER_CALL_LIMIT {
                    calls.truncated = true;
                    break;
                }
                sites.insert(ordinal);
                if !self.ids.contains(&Node::Symbol(source)) && sources.insert(source) {
                    calls.sources.push(self.symbol(source, anchor));
                    self.add_file(anchor.file)?;
                }
            }
        }
        self.result.member_calls = Some(calls);
        Ok((sources, sites))
    }

    fn references(&mut self, id: usize) -> Result<()> {
        let (sources, sites) = self.member_calls(id)?;
        let (index, control) = (self.index, self.control);
        // Sealed rows follow digests, which differ between projects. Readers of the
        // same files have to cut the same rows, so take them in source order.
        let mut rows = Vec::new();
        for (ordinal, row) in index.unbound(control).enumerate() {
            let row = row?;
            if sites.contains(&ordinal) {
                self.result.unresolved.push(facts::reference(row));
                continue;
            }
            let Some(source) = index.ordinal(&row.from_occurrence) else {
                continue;
            };
            let related = self.ids.contains(&Node::Symbol(source));
            if (related || sources.contains(&source))
                && row.reference_name.encode_utf16().count() <= 512
                && index
                    .selectable(source)
                    .is_some_and(|anchor| anchor.has_site(row.evidence_span))
            {
                rows.push((
                    index.place(Node::Symbol(source)),
                    row.evidence_span,
                    row.reference_name.as_str(),
                    source,
                    related,
                    row,
                ));
            }
        }
        rows.sort_by(|a, b| (&a.0, a.1, a.2, a.3).cmp(&(&b.0, b.1, b.2, b.3)));
        let (mut related_rows, mut supplemental) = (0, 0);
        let mut incomplete = HashSet::new();
        for (_, _, _, source, related, row) in rows {
            let count = if related {
                &mut related_rows
            } else {
                &mut supplemental
            };
            if *count < self.limit {
                *count += 1;
                self.result.unresolved.push(facts::reference(row));
            } else if related {
                self.result.unresolved_truncated = true;
            } else if incomplete.insert(source)
                && let Some(calls) = &mut self.result.member_calls
            {
                calls
                    .incomplete_sources
                    .push(row.from_occurrence.to_string());
            }
        }
        Ok(())
    }
}
