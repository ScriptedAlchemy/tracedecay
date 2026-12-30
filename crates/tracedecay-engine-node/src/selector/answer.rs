//! The one call that hands a query to Blood, and the answer it leaves behind.
//! Blood reads the sealed tables itself. This side lends the text of the
//! records that Rust still owns, one batch of rows at a time.
use std::marker::PhantomData;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::{ptr, slice};

use napi::bindgen_prelude::ToNapiValue;
use napi::{Error, Result, Status, sys};
use tracedecay_code_index::ImportNamespaceV1;
use tracedecay_code_index::blood::Text;
use tracedecay_code_index::chunks::CodeIndexUnresolvedReferenceV1;

use super::{GenerationIndex, LineRange, Operation, Query, Summary};
use crate::capture::Roster;
use crate::declarations::{
    Anchor, Declaration, FileEntry, QueryWindow, SymbolLabel, authority_code, kind_bit,
};
use crate::facts::{self, ImportRow};
use crate::{Control, blood, native_error};

#[repr(C)]
struct FileRecord {
    path: Text,
    digest: Text,
    language: Text,
}

#[repr(C)]
struct SymbolRecord {
    occurrence: Text,
    identity: Text,
    signature: Text,
    visibility: Text,
    lines: u32,
}

#[repr(C)]
struct RelationRecord {
    kind: u64,
    start: u64,
    end: u64,
    authority: u32,
}

#[repr(C)]
struct ReferenceRecord {
    name: Text,
    kind: u64,
    start: u64,
    end: u64,
}

/// Slots are one-based. Zero is no file or no symbol.
#[repr(C)]
struct ImportRecord {
    specifier: Text,
    name: Text,
    language: Text,
    target_path: Text,
    target: Text,
    file: usize,
    target_file: usize,
    symbol: usize,
    start: u64,
    end: u64,
    statement_start: u64,
    statement_end: u64,
    statement: bool,
    side_effect: bool,
    checked: bool,
    public_binding: bool,
    type_only: bool,
}

/// Lends the records of one generation for one query. Every text belongs to
/// the generation or its roster, so it outlives the call.
struct Host<'a> {
    index: &'a GenerationIndex,
    /// Only a query that reads imports needs the roster.
    prepared: Option<&'a Roster>,
    control: &'a Control,
    resolve: bool,
    /// The next reference and its ordinal. Requests ascend within one pass.
    references: Option<(usize, References<'a>)>,
    /// Resolving targets is sequential and starts with the first request.
    imports: Option<Imports<'a>>,
    error: Option<Error>,
}

type References<'a> = Box<dyn Iterator<Item = &'a CodeIndexUnresolvedReferenceV1> + 'a>;
type Imports<'a> = Box<dyn Iterator<Item = Result<ImportRow<'a>>> + 'a>;

trait Record: Sized {
    fn read(host: &mut Host<'_>, ordinal: usize) -> Result<Self>;
}

fn missing() -> Error {
    native_error("missing sealed fact row")
}

impl Record for FileRecord {
    fn read(host: &mut Host<'_>, ordinal: usize) -> Result<Self> {
        let files = &host.index.sealed.snapshot().files;
        let row = files.get(ordinal).ok_or_else(missing)?;
        Ok(Self {
            path: row.logical_path.as_str().into(),
            digest: row.content_digest.as_str().into(),
            language: row.language.as_ref().map(|name| name.as_str()).into(),
        })
    }
}

impl Record for SymbolRecord {
    fn read(host: &mut Host<'_>, ordinal: usize) -> Result<Self> {
        let symbols = &host.index.sealed.symbols().symbols;
        let row = symbols.get(ordinal).ok_or_else(missing)?;
        Ok(Self {
            occurrence: row.occurrence.as_str().into(),
            identity: row.identity.as_str().into(),
            signature: row.signature.as_deref().into(),
            visibility: row.visibility.as_str().into(),
            lines: row.line_span,
        })
    }
}

impl Record for RelationRecord {
    fn read(host: &mut Host<'_>, ordinal: usize) -> Result<Self> {
        let edges = host.index.sealed.edges();
        let edge = edges.get(ordinal).ok_or_else(missing)?;
        Ok(Self {
            kind: kind_bit(edge.kind),
            start: edge.evidence_span.start_byte,
            end: edge.evidence_span.end_byte,
            authority: authority_code(edge.authority),
        })
    }
}

impl Record for ReferenceRecord {
    fn read(host: &mut Host<'_>, ordinal: usize) -> Result<Self> {
        let index = host.index;
        let resumed = host.references.take().filter(|(next, _)| *next <= ordinal);
        let (next, mut rows) = resumed.unwrap_or_else(|| {
            let rows = index.sealed.unresolved_references().map(|(_, row)| row);
            (0, Box::new(rows))
        });
        let row = rows.nth(ordinal - next).ok_or_else(missing)?;
        host.references = Some((ordinal + 1, rows));
        Ok(Self {
            name: row.reference_name.as_str().into(),
            kind: kind_bit(row.kind),
            start: row.evidence_span.start_byte,
            end: row.evidence_span.end_byte,
        })
    }
}

impl Record for ImportRecord {
    fn read(host: &mut Host<'_>, _: usize) -> Result<Self> {
        let index = host.index;
        let imports = match &mut host.imports {
            Some(imports) => imports,
            empty => {
                let prepared = host.prepared.ok_or_else(missing)?;
                let rows = facts::imports(index, prepared, host.resolve, host.control)?;
                empty.insert(Box::new(rows))
            }
        };
        let import = imports.next().ok_or_else(missing)??;
        let row = import.row;
        let file = index
            .file(&row.logical_path)
            .ok_or_else(|| native_error("sealed import names a missing file"))?;
        // The target's own record lends its ID, because the resolver's copy
        // ends with this row.
        let symbol = import
            .target_symbol
            .map(|id| index.ordinal(&id).ok_or_else(missing))
            .transpose()?;
        let symbols = &index.sealed.symbols().symbols;
        let statement = import.enclosing.unwrap_or(row.span);
        Ok(Self {
            specifier: row.module_specifier.as_str().into(),
            name: row.imported_name.as_deref().into(),
            language: import.language.into(),
            target_path: import.target_path.into(),
            target: symbol.map(|id| symbols[id].occurrence.as_str()).into(),
            file: file + 1,
            target_file: import
                .target_path
                .and_then(|path| index.file(path))
                .map_or(0, |id| id + 1),
            symbol: symbol.map_or(0, |id| id + 1),
            start: row.span.start_byte,
            end: row.span.end_byte,
            statement_start: statement.start_byte,
            statement_end: statement.end_byte,
            statement: import.enclosing.is_some(),
            side_effect: import.language.is_some()
                && row.namespace == ImportNamespaceV1::SideEffect,
            checked: import.checked,
            public_binding: row.is_public,
            type_only: row.namespace == ImportNamespaceV1::Type,
        })
    }
}

// Neither an error nor a panic may unwind through Blood.
unsafe extern "C" fn lend<T: Record>(
    context: usize,
    ordinals: *const usize,
    count: usize,
    rows: *mut T,
    len: usize,
) -> u32 {
    if ordinals.is_null() || rows.is_null() || count != len {
        return 0;
    }
    // SAFETY: `answer` lends its host to one synchronous query, which asks
    // serially. Blood lends an initialized batch of the same C layout.
    let (host, ordinals, rows) = unsafe {
        (
            &mut *(context as *mut Host<'_>),
            slice::from_raw_parts(ordinals, count),
            slice::from_raw_parts_mut(rows, len),
        )
    };
    let lent = catch_unwind(AssertUnwindSafe(|| {
        for (slot, &ordinal) in rows.iter_mut().zip(ordinals) {
            *slot = T::read(host, ordinal)?;
        }
        Ok(())
    }))
    .unwrap_or_else(|_| Err(native_error("fact provider panicked")));
    match lent {
        Ok(()) => 1,
        Err(error) => {
            host.error.get_or_insert(error);
            0
        }
    }
}

#[repr(C)]
struct Records {
    context: usize,
    files: usize,
    symbols: usize,
    relations: usize,
    references: usize,
    imports: usize,
    control: usize,
    check: usize,
}

#[derive(Clone, Copy)]
#[repr(u32)]
enum Ask {
    Facts = 1,
    Selection,
    Reached,
    Followed,
}

#[repr(C)]
struct Census {
    nodes: u32,
    edges: u32,
    files: u32,
    pending: u32,
}

#[repr(C)]
struct Plan<'a> {
    what: Ask,
    operation: u32,
    limit: u32,
    depth: u32,
    imports: usize,
    census: Census,
    exact: Text,
    suffix: Text,
    limited: bool,
    borrow: PhantomData<&'a str>,
}

#[repr(C)]
#[derive(Default)]
struct Outcome {
    tape: usize,
    visited: usize,
    truncated: bool,
}

impl Outcome {
    fn into_answer(self) -> Answer {
        Answer {
            tape: self.tape,
            vacant: Vacant::default(),
        }
    }
}

/// The most nodes that Blood lets one walk visit.
const VISIT_LIMIT: usize = 2000;

unsafe extern "C" {
    fn td_answer(
        plan: &Plan<'_>,
        windows: *const QueryWindow<'_>,
        window_count: usize,
        ranges: *const LineRange,
        range_count: usize,
        languages: *const Text,
        language_count: usize,
        files: *const FileEntry,
        file_count: usize,
        declarations: *const Declaration,
        declared: usize,
        labels: *const SymbolLabel,
        label_count: usize,
        anchors: *const Anchor,
        anchor_count: usize,
        pairs: *const u64,
        pair_count: usize,
        classes: *const u8,
        class_count: usize,
        slots: *const u64,
        slot_count: usize,
        tests: *const u64,
        test_words: usize,
        records: &Records,
        visited: *mut usize,
        visited_len: usize,
        outcome: &mut Outcome,
    ) -> u32;
    fn td_answer_values() -> *const std::ffi::c_void;
    fn td_answer_value(
        api: *const std::ffi::c_void,
        env: sys::napi_env,
        tape: usize,
        vacant: Vacant,
        out: *mut sys::napi_value,
    ) -> i32;
    fn td_release_answer(tape: usize);
}

/// What a generation without an indexed file answers.
#[derive(Clone, Copy, Default)]
#[repr(u32)]
enum Vacant {
    #[default]
    Facts = 1,
    Census,
    Selection,
    Reached,
    Account,
}

/// A finished answer that Blood owns. It borrows nothing from the generation,
/// so it can become JavaScript values after the job ends. Dropping it is the
/// only release.
#[derive(Default)]
pub struct Answer {
    /// Zero for an answer without a generation index.
    tape: usize,
    vacant: Vacant,
}

impl Answer {
    /// The answer before any declaration is admitted. Only a census is
    /// complete without one.
    pub(crate) fn empty(_: Summary, operation: Operation) -> Self {
        let vacant = if operation == Operation::Status {
            Vacant::Census
        } else {
            Vacant::Selection
        };
        Self { tape: 0, vacant }
    }

    /// No declaration was reached.
    pub(crate) fn unreached() -> Self {
        Self {
            tape: 0,
            vacant: Vacant::Reached,
        }
    }

    /// Without an index no walk is complete.
    pub(crate) fn unaccounted() -> Self {
        Self {
            tape: 0,
            vacant: Vacant::Account,
        }
    }

    /// Takes over a finished tape.
    pub(crate) fn sealed(tape: usize) -> Self {
        Self {
            tape,
            vacant: Vacant::default(),
        }
    }
}

impl Drop for Answer {
    fn drop(&mut self) {
        // SAFETY: this handle is the tape's only owner. Zero releases nothing.
        unsafe { td_release_answer(self.tape) }
    }
}

impl ToNapiValue for Answer {
    unsafe fn to_napi_value(env: sys::napi_env, answer: Self) -> Result<sys::napi_value> {
        let mut out = ptr::null_mut();
        // SAFETY: the bridge converts on the JavaScript thread that owns
        // `env`. Blood borrows the tape and the handles for this call.
        let status = unsafe {
            td_answer_value(
                td_answer_values(),
                env,
                answer.tape,
                answer.vacant,
                &mut out,
            )
        };
        match blood::checked(status)? {
            0 if !out.is_null() => Ok(out),
            code if code > 0 => Err(Error::new(
                Status::from(code),
                "cannot construct code engine answer",
            )),
            _ => Err(native_error("invalid code engine answer")),
        }
    }
}

impl GenerationIndex {
    fn answer(
        &self,
        ask: Ask,
        query: Option<&Query>,
        prepared: Option<&Roster>,
        resolve: bool,
        control: &Control,
        visited: &mut [usize],
    ) -> Result<Outcome> {
        let windows = match query {
            Some(query) => self.windows(query)?,
            None => Vec::new(),
        };
        let ranges = query
            .and_then(|query| query.ranges.as_deref())
            .unwrap_or_default();
        let member = query.and_then(|query| query.member.as_ref());
        let summary = &self.summary;
        let plan = Plan {
            what: ask,
            operation: query.map_or(0, |query| query.operation as u32),
            limit: query.map_or(Ok(0), |query| {
                u32::try_from(query.limit).map_err(native_error)
            })?,
            depth: query.map_or(0, |query| query.depth),
            imports: self.sealed.imports().len(),
            census: Census {
                nodes: summary.nodes,
                edges: summary.edges,
                files: summary.files,
                pending: summary.pending,
            },
            exact: member.map(|(exact, _)| exact.as_str()).into(),
            suffix: member.map(|(_, suffix)| suffix.as_str()).into(),
            limited: self.tests.limited(),
            borrow: PhantomData,
        };
        let languages = summary
            .indexed_languages
            .iter()
            .map(|name| name.as_str().into())
            .collect::<Vec<Text>>();
        let (pairs, classes, anchors) = self.graph_inputs();
        let (files, declarations, labels) =
            (self.store.entries(), self.declarations(), self.labels());
        let (slots, tests) = (self.store.reference_slots(), self.tests.words());
        let mut host = Host {
            index: self,
            prepared,
            control,
            resolve,
            references: None,
            imports: None,
            error: None,
        };
        let records = Records {
            context: ptr::from_mut(&mut host) as usize,
            files: lend::<FileRecord> as *const () as usize,
            symbols: lend::<SymbolRecord> as *const () as usize,
            relations: lend::<RelationRecord> as *const () as usize,
            references: lend::<ReferenceRecord> as *const () as usize,
            imports: lend::<ImportRecord> as *const () as usize,
            control: ptr::from_ref(control) as usize,
            check: blood::check_control as *const () as usize,
        };
        let mut outcome = Outcome::default();
        // SAFETY: every table belongs to the borrowed generation. Blood reads
        // them and calls the host only until it returns.
        let status = blood::checked(unsafe {
            td_answer(
                &plan,
                windows.as_ptr(),
                windows.len(),
                ranges.as_ptr(),
                ranges.len(),
                languages.as_ptr(),
                languages.len(),
                files.as_ptr(),
                files.len(),
                declarations.as_ptr(),
                declarations.len(),
                labels.as_ptr(),
                labels.len(),
                anchors.as_ptr(),
                anchors.len(),
                pairs.as_ptr(),
                pairs.len(),
                classes.as_ptr(),
                classes.len(),
                slots.as_ptr(),
                slots.len(),
                tests.as_ptr(),
                tests.len(),
                &records,
                visited.as_mut_ptr(),
                visited.len(),
                &mut outcome,
            )
        })?;
        if let Some(error) = host.error {
            return Err(error);
        }
        if status == 1 {
            return Ok(outcome);
        }
        control.checkpoint()?;
        Err(native_error(match (status, ask) {
            (2, _) => "invalid generation relation endpoint",
            (_, Ask::Facts) => "invalid sealed fact evidence",
            _ => "Blood graph query failed",
        }))
    }

    pub(crate) fn facts(
        &self,
        prepared: &Roster,
        resolve: bool,
        control: &Control,
    ) -> Result<Answer> {
        self.answer(Ask::Facts, None, Some(prepared), resolve, control, &mut [])
            .map(Outcome::into_answer)
    }

    pub(crate) fn select(
        &self,
        prepared: &Roster,
        query: &Query,
        control: &Control,
    ) -> Result<Answer> {
        let (ask, prepared) = (Ask::Selection, Some(prepared));
        self.answer(ask, Some(query), prepared, true, control, &mut [])
            .map(Outcome::into_answer)
    }

    pub(crate) fn reached(&self, query: &Query, control: &Control) -> Result<Answer> {
        self.answer(Ask::Reached, Some(query), None, false, control, &mut [])
            .map(Outcome::into_answer)
    }

    /// The declarations whose uses an answer about `query` has to explain, and
    /// whether the walk stopped before it had seen them all.
    pub(crate) fn followed(&self, query: &Query, control: &Control) -> Result<(bool, Vec<usize>)> {
        let mut visited = vec![0; VISIT_LIMIT];
        let ask = Ask::Followed;
        let outcome = self.answer(ask, Some(query), None, false, control, &mut visited)?;
        visited.truncate(outcome.visited);
        Ok((outcome.truncated, visited))
    }
}
