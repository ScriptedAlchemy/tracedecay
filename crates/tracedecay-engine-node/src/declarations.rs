//! Blood builds, owns and queries the tables derived from a sealed generation.
//! This side streams sealed rows by address and copies out what survives.
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::{ptr, slice};

use napi::Result;
use tracedecay_code_index::extract::{ParseOutcomeV1, is_declaration_kind};
use tracedecay_code_index::lineage::LineageSymbolRecordV1;
use tracedecay_code_index::production::CodeIndexPublishedGenerationV1;
use tracedecay_code_index::test_attribution::{
    GenerationTestJoinDispositionV1, GenerationTestJoinRecordV1,
};
use tracedecay_code_index::{is_test_file, is_test_marker};
use tracedecay_domain::{
    EdgeAuthorityV1, RelationEdgeKindV1, SnapshotFileDispositionV1, SourceSpan,
};

use crate::blood::OrdinalSet;
use crate::capture::Roster;
use crate::selector::{LineRange, TestRoots};
use crate::{Control, blood, native_error};

#[repr(C)]
struct Declaration {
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
struct Text {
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
struct SealedSymbol {
    occurrence: Text,
    simple: Text,
    qualified: Text,
    start: u32,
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

#[repr(C)]
struct SealedTest {
    occurrence: Text,
    current: bool,
}

/// The `RELATION_*` bit that names a kind in Blood.
fn kind_bit(kind: RelationEdgeKindV1) -> u64 {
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
    test_rows: RowStream,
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
    limited: bool,
    control: &'a Control,
    census: Option<Result<Census>>,
}

impl Finish<'_> {
    fn census(
        &self,
        languages: &[usize],
        flags: &[u8],
        annotations: &[RelationInput],
        tests: &[usize],
    ) -> Result<Census> {
        let symbols = self.sealed.symbols().symbols.len();
        Ok(Census {
            tests: if self.limited {
                TestRoots::Limited(OrdinalSet::limited(flags, annotations, self.control)?)
            } else {
                TestRoots::Current(OrdinalSet::new(symbols, tests)?)
            },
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
    flags: *const u8,
    flags_len: usize,
    annotations: *const RelationInput,
    annotations_len: usize,
    tests: *const usize,
    tests_len: usize,
) -> u32 {
    // SAFETY: `Store::seal` pins this context, and Blood lends its completed
    // lists until this one call returns.
    let (finish, languages, flags, annotations, tests) = unsafe {
        (
            &mut *(context as *mut Finish<'_>),
            lent(languages, languages_len),
            lent(flags, flags_len),
            lent(annotations, annotations_len),
            lent(tests, tests_len),
        )
    };
    let census = catch_unwind(AssertUnwindSafe(|| {
        finish.census(languages, flags, annotations, tests)
    }))
    .unwrap_or_else(|_| Err(native_error("generation index provider panicked")));
    let done = census.is_ok();
    finish.census = Some(census);
    u32::from(done)
}

unsafe extern "C" {
    fn td_seal_index(plan: &SealPlan, store: &mut Store) -> u32;
    fn td_release_sealed_index(store: &mut Store);
}

/// Blood allocates every table and records it here before filling it, so
/// dropping a partial store releases exactly what was built.
#[repr(C)]
#[derive(Default)]
pub(crate) struct Store {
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

impl Store {
    /// Index a sealed generation. Without `records` the tests are limited to
    /// marked declarations and test files.
    pub(crate) fn seal(
        sealed: &CodeIndexPublishedGenerationV1,
        prepared: &Roster,
        records: Option<&[GenerationTestJoinRecordV1]>,
        control: &Control,
    ) -> Result<(Self, Census)> {
        let snapshot = &sealed.snapshot().files;
        if snapshot.len() != prepared.len() {
            return Err(native_error(
                "sealed file count differs from the prepared roster",
            ));
        }
        let limited = records.is_none();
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
            simple: row.simple_name.as_str().into(),
            qualified: row.qualified_name.as_str().into(),
            start: row.start_line,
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
        let mut tests = records.unwrap_or_default().iter().map(|record| SealedTest {
            occurrence: record.attribution.test_occurrence.as_str().into(),
            current: matches!(
                record.disposition,
                GenerationTestJoinDispositionV1::Current { .. }
            ),
        });
        let mut census = Finish {
            sealed,
            limited,
            control,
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
            test_rows: RowStream::new(&mut tests),
            context: ptr::from_mut(&mut census) as usize,
            finish: finish as *const () as usize,
            control: ptr::from_ref(control) as usize,
            check: blood::check_control as *const () as usize,
            limited,
        };
        let mut store = Self::default();
        // SAFETY: every stream and the finish context outlive this call, which
        // is the only user of their addresses. The texts belong to the borrowed
        // generation and roster. A trap still leaves its tables in the store.
        let status = blood::checked(unsafe { td_seal_index(&plan, &mut store) })?;
        let reason = match (status, census.census) {
            (1, Some(Ok(census))) => return Ok((store, census)),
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
            (9, _) => "test attribution names a missing symbol",
            (10, _) => "cannot allocate generation index",
            _ => "invalid Blood generation index",
        };
        Err(native_error(reason))
    }

    pub(crate) fn present(&self) -> usize {
        self.present
    }

    pub(crate) fn pending(&self) -> usize {
        self.pending
    }

    fn words(&self) -> usize {
        self.edges + self.references
    }

    pub(crate) fn bytes(&self) -> usize {
        self.files * size_of::<FileEntry>()
            + self.symbols * size_of::<Anchor>()
            + self.declared * size_of::<Declaration>()
            + self.words().max(1) * size_of::<u64>()
            + self.edges
    }

    fn entries(&self) -> &[FileEntry] {
        // SAFETY: a sealed layout starts with one initialized entry per file.
        unsafe { slice::from_raw_parts(self.layout as *const FileEntry, self.files) }
    }

    pub(crate) fn rank(&self, file: usize) -> u32 {
        self.entries()[file].rank
    }

    pub(crate) fn admitted(&self, file: usize) -> bool {
        self.entries()[file].admitted == 1
    }

    pub(crate) fn anchor_slots(&self) -> &[Anchor] {
        let anchors = (self.layout as *const FileEntry).wrapping_add(self.files);
        // SAFETY: the zeroed suffix has one slot per symbol, including missing anchors.
        unsafe { slice::from_raw_parts(anchors.cast(), self.symbols) }
    }

    pub(crate) fn anchor(&self, symbol: usize) -> Option<&Anchor> {
        self.anchor_slots()
            .get(symbol)
            .filter(|row| row.file_slot != 0)
    }

    fn rows(&self) -> &[u64] {
        // SAFETY: sealing wrote one word per relation and then per reference.
        unsafe { slice::from_raw_parts(self.evidence as *const u64, self.words()) }
    }

    pub(crate) fn pairs(&self) -> &[u64] {
        &self.rows()[..self.edges]
    }

    pub(crate) fn reference_slots(&self) -> &[u64] {
        &self.rows()[self.edges..]
    }

    pub(crate) fn classes(&self) -> &[u8] {
        let classes = (self.evidence as *const u64).wrapping_add(self.words().max(1));
        // SAFETY: sealing wrote one trailing class byte per relation.
        unsafe { slice::from_raw_parts(classes.cast(), self.edges) }
    }

    /// Lend the first matching declarations in source order, and the total.
    pub(crate) fn select<T, F: FnOnce(&mut [u32], usize) -> Result<T>>(
        &self,
        symbols: &[Arc<LineageSymbolRecordV1>],
        name: Option<&str>,
        window: QueryWindow,
        ranges: &[LineRange],
        control: &Control,
        consume: F,
    ) -> Result<T> {
        control.checkpoint()?;
        let mut search = Search::<T, F> {
            symbols,
            consume: Some(consume),
            result: None,
        };
        // SAFETY: the store owns the immutable table and all callbacks finish
        // on this stack before the search, name or range slice expires.
        let status = blood::checked(unsafe {
            td_candidates(
                self.declarations as *const Declaration,
                self.declared,
                &window,
                ranges.as_ptr(),
                ranges.len(),
                &name.into(),
                ptr::from_ref(control) as usize,
                blood::check_control as *const () as usize,
                ptr::from_mut(&mut search) as usize,
                names::<T, F> as *const () as usize,
                emit::<T, F> as *const () as usize,
            )
        })?;
        match (status, search.result) {
            (1, Some(Ok(value))) => Ok(value),
            (_, Some(Err(error))) => Err(error),
            _ => {
                control.checkpoint()?;
                Err(native_error("invalid Blood declaration selection"))
            }
        }
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        // SAFETY: the generation's last borrow ended before its destructor.
        // Releasing a store that never sealed finds no table.
        unsafe { td_release_sealed_index(self) }
    }
}

#[repr(C)]
pub(crate) struct QueryWindow {
    pub file: u32,
    pub line: u32,
    pub limit: usize,
    pub restricted: bool,
}

unsafe extern "C" {
    fn td_groups(ids: *mut u32, len: usize, context: usize, visit: usize) -> bool;
    fn td_candidates(
        rows: *const Declaration,
        count: usize,
        query: &QueryWindow,
        ranges: *const LineRange,
        len: usize,
        name: &Text,
        control: usize,
        check: usize,
        context: usize,
        names: usize,
        emit: usize,
    ) -> u32;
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

struct Search<'a, T, F> {
    symbols: &'a [Arc<LineageSymbolRecordV1>],
    consume: Option<F>,
    result: Option<Result<T>>,
}

#[repr(C)]
struct CandidateName {
    id: usize,
    simple: Text,
    qualified: Text,
}

unsafe extern "C" fn names<T, F>(context: usize, rows: *mut CandidateName, len: usize) -> u32 {
    if rows.is_null() {
        return 0;
    }
    // SAFETY: the synchronous callback has exclusive access to this search and
    // to the initialized prefix of Blood's scratch batch.
    let (search, rows) = unsafe {
        (
            &*(context as *const Search<'_, T, F>),
            slice::from_raw_parts_mut(rows, len),
        )
    };
    for row in rows {
        let Some(symbol) = search.symbols.get(row.id) else {
            return 0;
        };
        row.simple = symbol.simple_name.as_str().into();
        row.qualified = symbol.qualified_name.as_str().into();
    }
    1
}

unsafe extern "C" fn emit<T, F: FnOnce(&mut [u32], usize) -> Result<T>>(
    context: usize,
    ids: *mut u32,
    len: usize,
    total: usize,
) -> u32 {
    // SAFETY: Blood lends the final prefix only for the duration of this call.
    let search = unsafe { &mut *(context as *mut Search<'_, T, F>) };
    if len > total || (len != 0 && ids.is_null()) {
        return 0;
    }
    let ids = if len == 0 {
        &mut []
    } else {
        // SAFETY: the final prefix is exclusively borrowed until emit returns.
        unsafe { slice::from_raw_parts_mut(ids, len) }
    };
    let Some(consume) = search.consume.take() else {
        return 0;
    };
    let result = catch_unwind(AssertUnwindSafe(|| consume(ids, total)))
        .unwrap_or_else(|_| Err(native_error("declaration consumer panicked")));
    let done = result.is_ok();
    search.result = Some(result);
    u32::from(done)
}

#[repr(C)]
struct Site {
    source: usize,
    kind: u64,
    start: u64,
    end: u64,
}

/// An annotation that Blood lends back to choose the limited test roots.
#[repr(C)]
pub(crate) struct RelationInput {
    site: Site,
    target: usize,
    authority: u32,
    role: u32,
}
