//! Bounded project-code reads over the retained sealed generation.

use std::sync::Arc;

use tracedecay_code_index::production::{
    CodeIndexProductionErrorV1, CodeIndexPublishedGenerationV1,
};
use tracedecay_domain::{SourceSpan, SymbolOccurrenceId};

use crate::capture::Roster;
use crate::declarations::{Anchor, Census, Declaration, QueryWindow, Store, SymbolLabel};
use crate::{Control, Result, native_error, production_error};

mod answer;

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

impl Operation {
    /// The numbers of engine/blood/query.blood.
    pub(crate) fn from_code(code: u32) -> Option<Self> {
        [
            Self::Status,
            Self::Symbols,
            Self::Callers,
            Self::Callees,
            Self::References,
            Self::Impact,
            Self::Tests,
            Self::Affected,
            Self::Path,
        ]
        .into_iter()
        .find(|operation| *operation as u32 == code)
    }
}

pub(crate) struct Selector<'a> {
    pub path: Option<&'a str>,
    pub name: Option<&'a str>,
    pub line: Option<u32>,
}

#[repr(C)]
pub(crate) struct LineRange {
    pub start: u32,
    pub end: u32,
}

/// A valid query, which borrows its texts from the request.
pub(crate) struct Query<'a> {
    pub operation: Operation,
    pub selector: Selector<'a>,
    pub to: Option<Selector<'a>>,
    pub ranges: Option<&'a [LineRange]>,
    pub member: Option<(&'a str, &'a str)>,
    pub limit: u32,
    pub depth: u32,
}

pub(crate) struct Summary {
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
    fn windows<'a>(&self, query: &Query<'a>) -> Result<Vec<QueryWindow<'a>>> {
        let source = self.window(&query.selector, query.ranges.is_some());
        let target = query.to.as_ref().map(|to| self.window(to, false));
        std::iter::once(source).chain(target).collect()
    }

    fn window<'a>(&self, selector: &Selector<'a>, restricted: bool) -> Result<QueryWindow<'a>> {
        let file = match selector.path {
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
            selector.name,
            restricted,
        ))
    }
}
