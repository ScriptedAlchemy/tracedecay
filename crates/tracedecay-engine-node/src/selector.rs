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
use crate::{Control, blood, native_error, production_error};

mod answer;

pub use answer::Answer;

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

#[derive(Default)]
pub struct Summary {
    pub nodes: u32,
    pub edges: u32,
    pub files: u32,
    pub pending: u32,
    pub indexed_languages: Vec<String>,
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
    pub(crate) fn limited(&self) -> bool {
        matches!(self, Self::Limited(_))
    }

    fn words(&self) -> &[u64] {
        match self {
            Self::Current(bits) => bits,
            Self::Limited(bits) => bits,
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

    pub(crate) fn graph_inputs(&self) -> (&[u64], &[u8], &[Anchor]) {
        (
            self.store.pairs(),
            self.store.classes(),
            self.store.anchor_slots(),
        )
    }

    pub(crate) fn ordinal(&self, id: &SymbolOccurrenceId) -> Option<usize> {
        self.sealed
            .symbols()
            .symbols
            .binary_search_by(|row| row.occurrence.cmp(id))
            .ok()
    }

    pub(crate) fn declarations(&self) -> &[Declaration] {
        self.store.declarations()
    }

    pub(crate) fn labels(&self) -> &[SymbolLabel] {
        self.store.labels()
    }

    pub(crate) fn admitted(&self, path: &str) -> bool {
        self.file(path).is_some_and(|file| self.admitted_file(file))
    }

    pub(crate) fn admitted_file(&self, file: usize) -> bool {
        self.store.admitted(file)
    }

    pub(crate) fn file(&self, path: &str) -> Option<usize> {
        self.sealed
            .snapshot()
            .files
            .binary_search_by(|row| row.logical_path.as_str().cmp(path))
            .ok()
    }

    /// The source selector, then the end of a path.
    fn windows<'a>(&self, query: &'a Query) -> Result<Vec<QueryWindow<'a>>> {
        let source = self.window(&query.selector, query.ranges.is_some());
        let target = query.to.as_ref().map(|to| self.window(to, false));
        std::iter::once(source).chain(target).collect()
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

#[repr(C)]
#[derive(Default)]
struct SelectorShape {
    has_path: bool,
    has_name: bool,
    has_line: bool,
    name_units: usize,
    line: u32,
}

impl From<&Selector> for SelectorShape {
    fn from(selector: &Selector) -> Self {
        Self {
            has_path: selector.path.is_some(),
            has_name: selector.name.is_some(),
            has_line: selector.line.is_some(),
            name_units: selector
                .name
                .as_ref()
                .map_or(0, |s| s.encode_utf16().count()),
            line: selector.line.unwrap_or_default(),
        }
    }
}

#[repr(C)]
struct QueryShape {
    source: SelectorShape,
    target: SelectorShape,
    operation: u32,
    limit: u32,
    depth: u32,
    has_target: bool,
    has_ranges: bool,
    has_member: bool,
}

unsafe extern "C" {
    fn td_valid_query(shape: &QueryShape, ranges: *const LineRange, count: usize) -> bool;
}

impl Query {
    pub(crate) fn valid(&self) -> Result<bool> {
        let ranges = self.ranges.as_deref().unwrap_or_default();
        let shape = QueryShape {
            source: (&self.selector).into(),
            target: self
                .to
                .as_ref()
                .map(SelectorShape::from)
                .unwrap_or_default(),
            operation: self.operation as u32,
            limit: u32::try_from(self.limit).map_err(native_error)?,
            depth: self.depth,
            has_target: self.to.is_some(),
            has_ranges: self.ranges.is_some(),
            has_member: self.member.is_some(),
        };
        // SAFETY: the read-only shape and ranges are borrowed only during validation.
        blood::checked(unsafe { td_valid_query(&shape, ranges.as_ptr(), ranges.len()) })
    }
}
