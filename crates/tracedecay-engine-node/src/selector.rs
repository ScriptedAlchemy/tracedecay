//! Bounded project-code reads over the retained sealed generation.

use std::sync::Arc;

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::production::{
    CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1,
};
use tracedecay_domain::{SourceSpan, SymbolOccurrenceId};

use crate::capture::Roster;
use crate::declarations::{Anchor, Census, Declaration, QueryWindow, Store, SymbolLabel};
use crate::facts::{File, Reference, Relation, Symbol};
use crate::traversal::{Direction, Follow, Graph, Node, Walk};
use crate::{Control, blood, native_error, production_error};

pub(crate) const VISIT_LIMIT: usize = 2000;

unsafe extern "C" {
    fn td_selection_reach(operation: u32, has_target: bool) -> u32;
}

mod dependencies;
mod dispatch;
mod execution;

pub(crate) use execution::SelectionHost;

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
    store: Store,
    summary: Summary,
}

pub(crate) enum TestRoots {
    Current(Arc<[u64]>),
    Limited(Vec<u64>),
}

impl TestRoots {
    fn contains(bits: &[u64], id: usize) -> bool {
        bits.get(id / 64)
            .is_some_and(|word| word & (1 << (id % 64)) != 0)
    }

    pub(crate) fn limited(&self) -> bool {
        matches!(self, Self::Limited(_))
    }

    pub(crate) fn confirmed(&self, id: usize) -> bool {
        matches!(self, Self::Current(bits) if Self::contains(bits, id))
    }

    pub(crate) fn potential(&self, id: usize) -> Option<bool> {
        match self {
            Self::Limited(bits) => Some(Self::contains(bits, id)),
            Self::Current(_) => None,
        }
    }

    pub(crate) fn routes(&self) -> &[u64] {
        match self {
            Self::Current(bits) => bits,
            Self::Limited(_) => &[],
        }
    }

    fn bytes(&self) -> usize {
        match self {
            // The sealed generation already accounts for its current roots.
            Self::Current(_) => 0,
            Self::Limited(bits) => bits.capacity() * size_of::<u64>(),
        }
    }
}

impl GenerationIndex {
    pub(crate) fn prepare(
        sealed: CodeIndexPublishedGenerationV1,
        prepared: &Roster,
        control: &Control,
    ) -> Result<Self> {
        // Finish attribution before allocating the index and its line tables.
        let current = match sealed.prepare_test_attribution(control) {
            Ok(authority) => Some(authority.root_words()),
            Err(CodeIndexProductionErrorV1::TestAttributionLimit) => None,
            Err(error) => return Err(production_error(error)),
        };
        let (
            store,
            Census {
                tests,
                indexed_languages,
            },
        ) = Store::seal(&sealed, prepared, current, control)?;
        let count = |rows: usize| u32::try_from(rows).map_err(native_error);
        let summary = Summary {
            nodes: count(sealed.symbols().symbols.len())?,
            edges: count(sealed.edges().len())?,
            files: count(store.present())?,
            pending: count(store.pending())?,
            indexed_languages,
        };
        Ok(Self {
            sealed,
            tests,
            store,
            summary,
        })
    }

    pub(crate) fn retained_bytes(&self) -> u64 {
        self.sealed.retained_bytes().saturating_add(
            (self.store.bytes()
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
        let anchor = self.store.anchor(index)?;
        Some((
            &self
                .sealed
                .snapshot()
                .files
                .get(anchor.file())?
                .logical_path,
            anchor.span(),
        ))
    }

    fn selectable(&self, index: usize) -> Option<&Anchor> {
        self.store.anchor(index)
    }

    pub(crate) fn graph_inputs(&self) -> (&[u64], &[u8], &[Anchor]) {
        (
            self.store.pairs(),
            self.store.classes(),
            self.store.anchor_slots(),
        )
    }

    pub(crate) fn reference_slots(&self) -> &[u64] {
        self.store.reference_slots()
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
            Node::Symbol(id) => self.store.anchor(id)?.file(),
        };
        Some((
            self.store.rank(file),
            &self.sealed.snapshot().files[file].logical_path,
        ))
    }

    pub(crate) fn declarations(&self) -> &[Declaration] {
        self.store.declarations()
    }

    pub(crate) fn labels(&self) -> &[SymbolLabel] {
        self.store.labels()
    }

    pub(crate) fn indexed_count(&self) -> u32 {
        self.summary.files
    }

    pub(crate) fn admitted(&self, path: &str) -> bool {
        self.file(path).is_some_and(|file| self.admitted_file(file))
    }

    pub(crate) fn admitted_file(&self, file: usize) -> bool {
        self.store.admitted(file)
    }

    pub(crate) fn file_of(&self, symbol: usize) -> Option<usize> {
        Some(self.store.anchor(symbol)?.file())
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
        // SAFETY: only scalar values cross the ABI.
        let plan = blood::checked(unsafe {
            td_selection_reach(query.operation as u32, query.to.is_some())
        })?;
        if plan > 3 {
            return Err(native_error("invalid Blood query outcome"));
        }
        let selector = query
            .to
            .as_ref()
            .filter(|_| plan & 1 != 0)
            .unwrap_or(&query.selector);
        let follow = if plan & 2 != 0 {
            Follow::Dependencies
        } else {
            Follow::Calls
        };
        let window = self.window(selector, query.ranges.is_some())?;
        let graph = Graph::collect(self, Direction::Incoming, follow, None, control)?;
        graph.with_rows(control, |rows| {
            rows.with_walk(
                &window,
                query.ranges.as_deref().unwrap_or_default(),
                query.depth,
                accounting,
                control,
                consume,
            )
        })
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

    fn window<'a>(&self, selector: &'a Selector, restricted: bool) -> Result<QueryWindow<'a>> {
        let file = match selector.path.as_deref() {
            // A missing path is outside the roster. Only an omitted path
            // searches every file, including for reach and accounting.
            Some(path) => u32::try_from(
                self.file(path)
                    .unwrap_or(self.sealed.snapshot().files.len()),
            )
            .map_err(native_error)?,
            None => u32::MAX,
        };
        Ok(QueryWindow::new(
            file,
            selector.line.unwrap_or(0),
            selector.name.as_deref(),
            restricted,
        ))
    }
}
