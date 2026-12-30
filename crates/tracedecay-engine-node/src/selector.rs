//! Bounded project-code reads over the retained sealed generation.

use napi::Result;
use napi_derive::napi;
use tracedecay_code_index::production::{
    CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1,
};
use tracedecay_domain::{SourceSpan, SymbolOccurrenceId};

use crate::capture::Roster;
use crate::declarations::{Anchor, Census, QueryWindow, Store};
use crate::facts::{File, Reference, Relation, Symbol};
use crate::traversal::{Direction, Follow, Graph, Node, Reach, Walk};
use crate::{
    Control,
    blood::{self, OrdinalSet},
    native_error, production_error,
};

const VISIT_LIMIT: usize = 2000;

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
        // Finish attribution before allocating the index and its line tables.
        let limited = match sealed.prepare_test_attribution(control) {
            Ok(_) => false,
            Err(CodeIndexProductionErrorV1::TestAttributionLimit) => true,
            Err(error) => return Err(production_error(error)),
        };
        let read = sealed.test_attribution_read();
        let records = if limited {
            None
        } else {
            let evidence = read
                .evidence
                .as_ref()
                .ok_or_else(|| native_error("generation test attribution unavailable"))?;
            Some(evidence.records.as_slice())
        };
        let (
            store,
            Census {
                tests,
                indexed_languages,
            },
        ) = Store::seal(&sealed, prepared, records, control)?;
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

    pub(crate) fn declaration(&self, node: Node) -> Option<(SourceSpan, &str, &str)> {
        let Node::Symbol(id) = node else {
            return None;
        };
        let row = &self.sealed.symbols().symbols[id];
        Some((
            self.store.anchor(id)?.span(),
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
        self.with_candidates(
            selector,
            query.ranges.as_deref(),
            VISIT_LIMIT,
            control,
            |seeds, seeds_total| {
                let graph = Graph::collect(self, Direction::Incoming, follow, None, control)?;
                graph.with_rows(control, |rows| {
                    rows.with_walk(
                        seeds.iter().map(|&id| Node::Symbol(id as usize)),
                        query.depth,
                        VISIT_LIMIT,
                        Reach {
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
        self.store.select(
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
