//! Blood builds, owns and queries the tables derived from a sealed generation.
//! This side streams sealed rows by address and copies out what survives.
use std::marker::PhantomData;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::{ptr, slice};

use napi::Result;
use tracedecay_code_index::extract::{ParseOutcomeV1, is_declaration_kind};
use tracedecay_code_index::lineage::SymbolRows;
use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_code_index::{is_test_file, is_test_framework_callback, is_test_marker};
use tracedecay_domain::{
    EdgeAuthorityV1, RelationEdgeKindV1, SnapshotFileDispositionV1, SourceSpan,
};

use crate::capture::Roster;
use crate::selector::TestRoots;
use crate::{Control, blood, native_error};

#[repr(C)]
pub(crate) struct Declaration {
    id: u32,
    file: u32,
    start: u32,
    span: u32,
}

#[repr(C)]
struct FileEntry {
    rank: u32,
    admitted: u32,
}

#[repr(C)]
pub(crate) struct Anchor {
    file_slot: u32,
    start: u32,
    end: u32,
    site_slot: u32,
    after_last: u32,
}

impl Anchor {
    pub(crate) fn file(&self) -> usize {
        (self.file_slot - 1) as usize
    }
    pub(crate) fn span(&self) -> SourceSpan {
        SourceSpan {
            start_byte: self.start.into(),
            end_byte: self.end.into(),
        }
    }
    pub(crate) fn renderable(&self) -> bool {
        self.site_slot != 0
    }
}

/// A borrowed span. Blood reads a zero address as an absent text.
#[repr(C)]
#[derive(Clone, Copy)]
pub(crate) struct Text {
    address: usize,
    length: usize,
}

impl From<&[u8]> for Text {
    fn from(bytes: &[u8]) -> Self {
        Self {
            address: bytes.as_ptr() as usize,
            length: bytes.len(),
        }
    }
}

impl From<&str> for Text {
    fn from(text: &str) -> Self {
        text.as_bytes().into()
    }
}

impl<T: Into<Text>> From<Option<T>> for Text {
    fn from(value: Option<T>) -> Self {
        value.map_or(
            Self {
                address: 0,
                length: 0,
            },
            Into::into,
        )
    }
}

#[repr(C)]
struct SealedFile {
    path: Text,
    occurrence: Text,
    language: Text,
    source: Text,
    rank: u32,
    matches: bool,
    present: bool,
    test: bool,
}

#[repr(C)]
struct SealedCoverage {
    path: Text,
    unread: bool,
}

#[repr(C)]
pub(crate) struct SymbolLabel {
    simple: Text,
    qualified: Text,
    kind: Text,
    start: u32,
    test_callback: bool,
}

#[repr(C)]
struct SealedSymbol {
    occurrence: Text,
    label: SymbolLabel,
    span: u32,
    declaration: bool,
    marker: bool,
}

#[repr(C)]
struct SealedChunk {
    file: Text,
    symbol: Text,
    start: u64,
    end: u64,
}

#[repr(C)]
struct SealedRelation {
    source: Text,
    target: Text,
    kind: u64,
    start: u64,
    end: u64,
    authority: u32,
}

#[repr(C)]
struct SealedReference {
    source: Text,
    kind: u64,
    start: u64,
    end: u64,
}

/// The `RELATION_*` bit that names a kind in Blood.
pub(crate) fn kind_bit(kind: RelationEdgeKindV1) -> u64 {
    match kind {
        RelationEdgeKindV1::Calls => 1,
        RelationEdgeKindV1::Uses => 2,
        RelationEdgeKindV1::TypeOf => 4,
        RelationEdgeKindV1::Contains => 8,
        RelationEdgeKindV1::Implements => 16,
        RelationEdgeKindV1::Extends => 32,
        RelationEdgeKindV1::Annotates => 64,
        RelationEdgeKindV1::Returns => 128,
        RelationEdgeKindV1::Receives => 256,
    }
}

fn authority_code(authority: EdgeAuthorityV1) -> u32 {
    match authority {
        EdgeAuthorityV1::SyntaxExact => 1,
        EdgeAuthorityV1::NameResolved => 2,
        EdgeAuthorityV1::CompilerOrLspResolved => 3,
        EdgeAuthorityV1::DynamicObserved => 4,
        EdgeAuthorityV1::HeuristicCandidate => 5,
        EdgeAuthorityV1::UnknownUnsupported => 6,
    }
}

/// One pass over sealed rows, drained a batch at a time.
#[repr(C)]
struct RowStream {
    context: usize,
    fill: usize,
}

impl RowStream {
    fn new<T, I: Iterator<Item = T>>(rows: &mut I) -> Self {
        Self {
            context: ptr::from_mut(rows) as usize,
            fill: fill::<T, I> as *const () as usize,
        }
    }
}

unsafe extern "C" fn fill<T, I: Iterator<Item = T>>(
    context: usize,
    out: *mut T,
    len: usize,
) -> usize {
    if out.is_null() {
        return usize::MAX;
    }
    // SAFETY: `Store::seal` pins the iterator. Blood lends an exclusive
    // initialized batch of the same C layout and calls back serially.
    let (rows, out) = unsafe {
        (
            &mut *(context as *mut I),
            slice::from_raw_parts_mut(out, len),
        )
    };
    catch_unwind(AssertUnwindSafe(|| {
        let mut count = 0;
        for (slot, row) in out.iter_mut().zip(rows) {
            *slot = row;
            count += 1;
        }
        count
    }))
    .unwrap_or(usize::MAX)
}

#[repr(C)]
struct SealPlan {
    files: usize,
    symbols: usize,
    edges: usize,
    references: usize,
    file_rows: RowStream,
    coverage_rows: RowStream,
    symbol_rows: RowStream,
    chunk_rows: RowStream,
    relation_rows: RowStream,
    reference_rows: RowStream,
    context: usize,
    finish: usize,
    control: usize,
    check: usize,
    limited: bool,
}

/// What a seal leaves outside Blood's tables.
pub(crate) struct Census {
    pub tests: TestRoots,
    pub indexed_languages: Vec<String>,
}

struct Finish<'a> {
    sealed: &'a CodeIndexPublishedGenerationV1,
    current: Option<Arc<[u64]>>,
    census: Option<Result<Census>>,
}

impl Finish<'_> {
    fn census(&mut self, languages: &[usize], potential: &[u64]) -> Result<Census> {
        let words = self.sealed.symbols().symbols.len().div_ceil(64).max(1);
        let tests = match self.current.take() {
            Some(bits) if bits.len() == words && potential.is_empty() => TestRoots::Current(bits),
            None if potential.len() == words => {
                let mut bits = Vec::new();
                bits.try_reserve_exact(words)
                    .map_err(|_| native_error("cannot allocate potential test roots"))?;
                bits.extend_from_slice(potential);
                TestRoots::Limited(bits)
            }
            _ => return Err(native_error("invalid generation test roots")),
        };
        Ok(Census {
            tests,
            indexed_languages: languages
                .iter()
                .filter_map(|&file| self.sealed.snapshot().files.get(file)?.language.as_ref())
                .map(ToString::to_string)
                .collect(),
        })
    }
}

/// # Safety
/// A nonempty list must be initialized and live for the returned borrow.
unsafe fn lent<'a, T>(rows: *const T, len: usize) -> &'a [T] {
    if len == 0 {
        // Empty Blood vectors may use null pointers.
        &[]
    } else {
        // SAFETY: guaranteed by the caller.
        unsafe { slice::from_raw_parts(rows, len) }
    }
}

unsafe extern "C" fn finish(
    context: usize,
    languages: *const usize,
    languages_len: usize,
    potential: *const u64,
    potential_len: usize,
) -> u32 {
    // SAFETY: `Store::seal` pins this context, and Blood lends its completed
    // lists until this one call returns.
    let (finish, languages, potential) = unsafe {
        (
            &mut *(context as *mut Finish<'_>),
            lent(languages, languages_len),
            lent(potential, potential_len),
        )
    };
    let census = catch_unwind(AssertUnwindSafe(|| finish.census(languages, potential)))
        .unwrap_or_else(|_| Err(native_error("generation index provider panicked")));
    let done = census.is_ok();
    finish.census = Some(census);
    u32::from(done)
}

unsafe extern "C" {
    fn td_seal_index(plan: &SealPlan, store: &mut Tables) -> u32;
    fn td_release_sealed_index(store: &mut Tables);
}

/// Blood allocates every table and records it here before filling it, so
/// dropping a partial store releases exactly what was built.
#[repr(C)]
#[derive(Default)]
struct Tables {
    layout: usize,
    files: usize,
    symbols: usize,
    declarations: usize,
    declared: usize,
    evidence: usize,
    edges: usize,
    references: usize,
    pending: usize,
    present: usize,
}

/// The shared rows own the string buffers addressed by the label table.
/// Both stay private so a table cannot outlive its backing records.
pub(crate) struct Store {
    tables: Tables,
    _symbols: SymbolRows,
}

impl Store {
    /// Index a sealed generation. Without current roots the tests are limited to
    /// marked declarations and test files.
    pub(crate) fn seal(
        sealed: &CodeIndexPublishedGenerationV1,
        prepared: &Roster,
        current: Option<Arc<[u64]>>,
        control: &Control,
    ) -> Result<(Self, Census)> {
        let snapshot = &sealed.snapshot().files;
        if snapshot.len() != prepared.len() {
            return Err(native_error(
                "sealed file count differs from the prepared roster",
            ));
        }
        let limited = current.is_none();
        let symbols = &sealed.symbols().symbols;
        let mut files = snapshot.iter().zip(prepared.rows()).map(|(row, view)| {
            let present = row.disposition == SnapshotFileDispositionV1::Present;
            SealedFile {
                path: row.logical_path.as_str().into(),
                occurrence: row.file_occurrence_id.as_str().into(),
                language: row.language.as_ref().map(|name| name.as_str()).into(),
                source: view
                    .captured
                    .as_ref()
                    .map(|captured| &captured.source_bytes[..])
                    .into(),
                rank: view.rank,
                matches: view.file == *row,
                present,
                test: limited && present && is_test_file(&row.logical_path),
            }
        });
        let mut coverage = sealed
            .analysis_coverage()
            .map(|(path, batch)| SealedCoverage {
                path: path.into(),
                unread: matches!(batch.parse_outcome, ParseOutcomeV1::NotRead { .. }),
            });
        let mut symbol_rows = symbols.iter().map(|row| SealedSymbol {
            occurrence: row.occurrence.as_str().into(),
            label: SymbolLabel {
                simple: row.simple_name.as_str().into(),
                qualified: row.qualified_name.as_str().into(),
                kind: row.kind.as_str().into(),
                start: row.start_line,
                test_callback: is_test_framework_callback(row),
            },
            span: row.line_span,
            declaration: is_declaration_kind(&row.kind),
            marker: limited && is_test_marker(row),
        });
        let mut chunks = sealed.chunks().chunks().iter().map(|chunk| {
            let anchor = &chunk.anchor;
            SealedChunk {
                file: anchor.file_occurrence_id.as_str().into(),
                symbol: anchor
                    .symbol_occurrence_id
                    .as_ref()
                    .map(|id| id.as_str())
                    .into(),
                start: anchor.source_span.start_byte,
                end: anchor.source_span.end_byte,
            }
        });
        let mut relations = sealed.edges().iter().map(|edge| SealedRelation {
            source: edge.from_occurrence.as_str().into(),
            target: edge.to_occurrence.as_str().into(),
            kind: kind_bit(edge.kind),
            start: edge.evidence_span.start_byte,
            end: edge.evidence_span.end_byte,
            authority: authority_code(edge.authority),
        });
        let mut references = sealed
            .unresolved_references()
            .map(|(_, row)| SealedReference {
                source: row.from_occurrence.as_str().into(),
                kind: kind_bit(row.kind),
                start: row.evidence_span.start_byte,
                end: row.evidence_span.end_byte,
            });
        let mut census = Finish {
            sealed,
            current,
            census: None,
        };
        let plan = SealPlan {
            files: snapshot.len(),
            symbols: symbols.len(),
            edges: sealed.edges().len(),
            references: sealed.unresolved_references().count(),
            file_rows: RowStream::new(&mut files),
            coverage_rows: RowStream::new(&mut coverage),
            symbol_rows: RowStream::new(&mut symbol_rows),
            chunk_rows: RowStream::new(&mut chunks),
            relation_rows: RowStream::new(&mut relations),
            reference_rows: RowStream::new(&mut references),
            context: ptr::from_mut(&mut census) as usize,
            finish: finish as *const () as usize,
            control: ptr::from_ref(control) as usize,
            check: blood::check_control as *const () as usize,
            limited,
        };
        let mut tables = Tables::default();
        // SAFETY: every stream and the finish context outlive this call, which
        // is the only user of their addresses. The texts belong to the borrowed
        // generation and roster. A trap still leaves its tables in the store.
        let status = blood::checked(unsafe { td_seal_index(&plan, &mut tables) })?;
        let reason = match (status, census.census) {
            (1, Some(Ok(census))) => {
                let store = Self {
                    tables,
                    _symbols: symbols.clone(),
                };
                return Ok((store, census));
            }
            (_, Some(Err(error))) => return Err(error),
            (2, _) => {
                control.checkpoint()?;
                "interrupted generation index"
            }
            (3, _) => "sealed file differs from the prepared roster",
            (4, _) => "missing file language",
            (5, _) => "missing captured source",
            (6, _) => "missing sealed file",
            (7, _) => "invalid sealed source anchors",
            (8, _) => "invalid generation evidence join",
            (9, _) => "invalid potential test roots",
            (10, _) => "cannot allocate generation index",
            _ => "invalid Blood generation index",
        };
        Err(native_error(reason))
    }

    pub(crate) fn present(&self) -> usize {
        self.tables.present
    }

    pub(crate) fn pending(&self) -> usize {
        self.tables.pending
    }

    fn words(&self) -> usize {
        self.tables.edges + self.tables.references
    }

    pub(crate) fn bytes(&self) -> usize {
        self.tables.files * size_of::<FileEntry>()
            + self.tables.symbols * (size_of::<Anchor>() + size_of::<SymbolLabel>())
            + size_of::<SymbolRows>()
            + self.tables.declared * size_of::<Declaration>()
            + self.words().max(1) * size_of::<u64>()
            + self.tables.edges
    }

    fn entries(&self) -> &[FileEntry] {
        // SAFETY: a sealed layout starts with one initialized entry per file.
        unsafe { slice::from_raw_parts(self.tables.layout as *const FileEntry, self.tables.files) }
    }

    pub(crate) fn rank(&self, file: usize) -> u32 {
        self.entries()[file].rank
    }

    pub(crate) fn admitted(&self, file: usize) -> bool {
        self.entries()
            .get(file)
            .is_some_and(|entry| entry.admitted == 1)
    }

    pub(crate) fn available(&self, window: &QueryWindow<'_>) -> bool {
        window.file == u32::MAX || self.admitted(window.file as usize)
    }

    pub(crate) fn declarations(&self) -> &[Declaration] {
        // SAFETY: Blood wrote this many source-ordered rows, or no table.
        unsafe {
            lent(
                self.tables.declarations as *const Declaration,
                self.tables.declared,
            )
        }
    }

    fn label_base(&self) -> *const SymbolLabel {
        (self.tables.layout as *const FileEntry)
            .wrapping_add(self.tables.files)
            .cast()
    }

    pub(crate) fn labels(&self) -> &[SymbolLabel] {
        // SAFETY: the file prefix is a multiple of eight bytes. Every symbol
        // has one initialized label, backed by the shared symbol rows.
        unsafe { slice::from_raw_parts(self.label_base(), self.tables.symbols) }
    }

    pub(crate) fn anchor_slots(&self) -> &[Anchor] {
        let anchors = self.label_base().wrapping_add(self.tables.symbols);
        // SAFETY: the zeroed suffix has one slot per symbol, including missing anchors.
        unsafe { slice::from_raw_parts(anchors.cast(), self.tables.symbols) }
    }

    pub(crate) fn anchor(&self, symbol: usize) -> Option<&Anchor> {
        self.anchor_slots()
            .get(symbol)
            .filter(|row| row.file_slot != 0)
    }

    fn rows(&self) -> &[u64] {
        // SAFETY: sealing wrote one word per relation and then per reference.
        unsafe { slice::from_raw_parts(self.tables.evidence as *const u64, self.words()) }
    }

    pub(crate) fn pairs(&self) -> &[u64] {
        &self.rows()[..self.tables.edges]
    }

    pub(crate) fn reference_slots(&self) -> &[u64] {
        &self.rows()[self.tables.edges..]
    }

    pub(crate) fn classes(&self) -> &[u8] {
        let classes = (self.tables.evidence as *const u64).wrapping_add(self.words().max(1));
        // SAFETY: sealing wrote one trailing class byte per relation.
        unsafe { slice::from_raw_parts(classes.cast(), self.tables.edges) }
    }
}

impl Drop for Tables {
    fn drop(&mut self) {
        // SAFETY: the generation's last borrow ended before its destructor.
        // Releasing a store that never sealed finds no table.
        unsafe { td_release_sealed_index(self) }
    }
}

#[repr(C)]
pub(crate) struct QueryWindow<'a> {
    name: Text,
    file: u32,
    line: u32,
    restricted: bool,
    borrow: PhantomData<&'a str>,
}

impl<'a> QueryWindow<'a> {
    pub(crate) fn new(file: u32, line: u32, name: Option<&'a str>, restricted: bool) -> Self {
        Self {
            name: name.into(),
            file,
            line,
            restricted,
            borrow: PhantomData,
        }
    }
}

unsafe extern "C" {
    fn td_groups(ids: *mut u32, len: usize, context: usize, visit: usize) -> bool;
}

pub(crate) enum GroupAction {
    Admit,
    Callers,
    Imports,
}

pub(crate) fn groups(
    ids: &mut [u32],
    mut visit: impl FnMut(GroupAction, usize) -> Result<bool>,
) -> Result<()> {
    struct Context<'a> {
        visit: &'a mut dyn FnMut(GroupAction, usize) -> Result<bool>,
        error: Option<napi::Error>,
    }
    unsafe extern "C" fn dispatch(context: usize, phase: u32, id: u32) -> u32 {
        // SAFETY: the group driver calls synchronously with its borrowed context.
        let ctx = unsafe { &mut *(context as *mut Context<'_>) };
        let action = match phase {
            1 => GroupAction::Admit,
            2 => GroupAction::Callers,
            3 => GroupAction::Imports,
            _ => return 0,
        };
        match catch_unwind(AssertUnwindSafe(|| (ctx.visit)(action, id as usize)))
            .unwrap_or_else(|_| Err(native_error("group provider panicked")))
        {
            Ok(true) => 1,
            Ok(false) => 2,
            Err(error) => {
                ctx.error = Some(error);
                0
            }
        }
    }
    let mut ctx = Context {
        visit: &mut visit,
        error: None,
    };
    // SAFETY: only Blood mutates the candidate slice during dispatch.
    let ok = blood::checked(unsafe {
        td_groups(
            ids.as_mut_ptr(),
            ids.len(),
            std::ptr::from_mut(&mut ctx) as usize,
            dispatch as *const () as usize,
        )
    })?;
    if ok {
        Ok(())
    } else {
        Err(ctx
            .error
            .unwrap_or_else(|| native_error("invalid group selection")))
    }
}
