//! Blood's form of the typed records. Blood keeps its own copy of every file
//! and seals the generation, and Rust builds its tables from the sealed order
//! until their readers have moved.

use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::slice;
use std::sync::Arc;

use tracedecay_code_extraction::{
    GoMethodSetRowV1, GoTypeTokenV1, GoTypeV1, ImportModuleKindV1, ImportNamespaceV1,
    ImportReexportScopeV1, TypeScriptReceiverV1, TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    EdgeAuthorityV1, EdgeKind, RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId,
    UnmodeledImportShapeV1,
};

use crate::chunks::{
    CodeIndexEdgeAbstentionReasonV1, CodeIndexGoMethodSetRowV1, CodeIndexImportEvidenceV1,
    CodeIndexTypeScriptTypeRowV1, IndexedFileV1,
};
use crate::extract::ParseOutcomeV1;
use crate::lineage::{LineageSymbolRecordV1, SymbolOrderErrorV1};
use crate::production::CodeIndexProductionErrorV1;

unsafe extern "C" {
    fn td_store_file(
        text: *const u8,
        text_len: usize,
        words: *const u64,
        words_len: usize,
        bytes: *mut u64,
        bytes_len: usize,
    ) -> u64;
    fn td_release_file(handle: u64);
    fn td_order_symbols(
        files: *const u64,
        files_len: usize,
        rows: *mut FileRow,
        rows_len: usize,
    ) -> u32;
    fn td_store_generation(
        id: *const u8,
        id_len: usize,
        files: *const u64,
        files_len: usize,
        symbols: *const FileRow,
        symbols_len: usize,
        cross: *const CrossEdge,
        cross_len: usize,
        stored: *mut u64,
        stored_len: usize,
    ) -> bool;
    fn td_release_generation(handle: u64);
    fn td_read_generation(handle: u64, context: usize, read: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// A row of a file's table.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub(crate) struct FileRow {
    file: u32,
    row: u32,
}

impl FileRow {
    pub(crate) fn new(file: usize, row: usize) -> Self {
        Self {
            file: ordinal(file),
            row: ordinal(row),
        }
    }

    pub(crate) fn file(self) -> usize {
        self.file as usize
    }

    pub(crate) fn row(self) -> usize {
        self.row as usize
    }
}

/// A relation between symbols of two files.
#[repr(C)]
pub(crate) struct CrossEdge {
    from: FileRow,
    to: FileRow,
    kind: u64,
    authority: u32,
    start: u64,
    end: u64,
}

impl CrossEdge {
    pub(crate) fn new(
        from: FileRow,
        to: FileRow,
        kind: RelationEdgeKindV1,
        authority: EdgeAuthorityV1,
        span: SourceSpan,
    ) -> Self {
        Self {
            from,
            to,
            kind: relation_bit(kind),
            authority: authority_code(authority),
            start: span.start_byte,
            end: span.end_byte,
        }
    }
}

/// A sealed relation. Its ends are ordinals in the generation's symbols.
#[repr(C)]
pub(crate) struct StoredEdge {
    from: u32,
    to: u32,
    kind: u64,
    authority: u32,
    start: u64,
    end: u64,
}

const RELATIONS: [RelationEdgeKindV1; 9] = [
    RelationEdgeKindV1::Calls,
    RelationEdgeKindV1::Uses,
    RelationEdgeKindV1::TypeOf,
    RelationEdgeKindV1::Contains,
    RelationEdgeKindV1::Implements,
    RelationEdgeKindV1::Extends,
    RelationEdgeKindV1::Annotates,
    RelationEdgeKindV1::Returns,
    RelationEdgeKindV1::Receives,
];

const AUTHORITIES: [EdgeAuthorityV1; 6] = [
    EdgeAuthorityV1::SyntaxExact,
    EdgeAuthorityV1::NameResolved,
    EdgeAuthorityV1::CompilerOrLspResolved,
    EdgeAuthorityV1::DynamicObserved,
    EdgeAuthorityV1::HeuristicCandidate,
    EdgeAuthorityV1::UnknownUnsupported,
];

impl StoredEdge {
    pub(crate) fn ends(&self) -> [usize; 2] {
        [self.from as usize, self.to as usize]
    }

    pub(crate) fn kind(&self) -> RelationEdgeKindV1 {
        RELATIONS[self.kind.trailing_zeros() as usize]
    }

    pub(crate) fn authority(&self) -> EdgeAuthorityV1 {
        AUTHORITIES[self.authority as usize - 1]
    }

    pub(crate) fn span(&self) -> SourceSpan {
        SourceSpan {
            start_byte: self.start,
            end_byte: self.end,
        }
    }
}

fn relation_bit(kind: RelationEdgeKindV1) -> u64 {
    1 << kind as u32
}

fn authority_code(authority: EdgeAuthorityV1) -> u32 {
    authority as u32 + 1
}

/// The extraction tag of an observed relation.
fn relation_tag(kind: EdgeKind) -> u64 {
    match kind {
        EdgeKind::Calls => 8,
        EdgeKind::Extends => 17,
        EdgeKind::Uses => 29,
        EdgeKind::Implements => 30,
        EdgeKind::Receives => 50,
        EdgeKind::TypeOf => 99,
        EdgeKind::Returns => 100,
        EdgeKind::DerivesMacro => 101,
        EdgeKind::Contains => 115,
        EdgeKind::Annotates => 116,
    }
}

/// Tables of one file hold fewer rows than its text has bytes.
fn ordinal(row: usize) -> u32 {
    u32::try_from(row).unwrap_or(u32::MAX)
}

/// The columns of one file in the order `read_file` takes them.
#[derive(Default)]
struct Rows {
    text: Vec<u8>,
    words: Vec<u64>,
}

impl Rows {
    fn word(&mut self, value: impl Into<u64>) {
        self.words.push(value.into());
    }

    fn text(&mut self, value: &str) {
        self.word(self.text.len() as u64);
        self.word(value.len() as u64);
        self.text.extend_from_slice(value.as_bytes());
    }

    fn optional(&mut self, value: Option<&str>) {
        match value {
            Some(value) => self.text(value),
            None => self.words.extend([u64::MAX, 0]),
        }
    }

    fn span(&mut self, span: SourceSpan) {
        self.words.extend([span.start_byte, span.end_byte]);
    }

    fn table<T>(&mut self, rows: &[T], mut write: impl FnMut(&mut Self, &T)) {
        self.word(rows.len() as u64);
        for row in rows {
            write(self, row);
        }
    }

    fn file(file: &IndexedFileV1) -> Self {
        let symbol = |id: &SymbolOccurrenceId| {
            let at = file.symbols.binary_search_by(|row| row.occurrence.cmp(id));
            at.map_or(u32::MAX, ordinal)
        };
        let mut out = Self::default();
        out.text(&file.logical_path);
        out.text(file.file_occurrence_id.as_str());
        out.text(file.content_digest.as_str());
        out.text(file.language.as_str());
        let (outcome, reason) = match &file.parse_outcome {
            ParseOutcomeV1::Complete => (3_u64, ""),
            ParseOutcomeV1::Partial { reason } => (4, reason.as_str()),
            ParseOutcomeV1::NotRead { reason } => (1, reason.as_str()),
        };
        out.word(outcome);
        out.text(reason);
        out.word(file.truncated);
        out.table(&file.symbols, |out, row| out.symbol(row));
        out.table(&file.edges, |out, row| {
            out.word(symbol(&row.from_occurrence));
            out.word(symbol(&row.to_occurrence));
            out.word(relation_bit(row.kind));
            out.word(authority_code(row.authority));
            out.span(row.evidence_span);
        });
        out.table(&file.edge_abstentions, |out, row| {
            out.text(&row.source_node_id);
            out.text(&row.target_node_id);
            out.word(relation_tag(row.kind));
            out.word(row.reason == CodeIndexEdgeAbstentionReasonV1::UnsupportedRelationKind);
        });
        out.table(&file.imports, Self::import);
        out.table(&file.unresolved_references, |out, row| {
            out.word(symbol(&row.from_occurrence));
            out.text(&row.reference_name);
            out.word(relation_bit(row.kind));
            out.span(row.evidence_span);
            out.word(match row.unmodeled_import {
                None => 0_u64,
                Some(UnmodeledImportShapeV1::BlockGlob) => 1,
                Some(UnmodeledImportShapeV1::InlineModuleGlob) => 2,
            });
            out.word(row.argument_count.map_or(u64::MAX, u64::from));
            out.word(row.ambiguous_local);
        });
        out.table(&file.callable_arities, |out, row| {
            out.word(symbol(&row.occurrence));
            out.word(row.arity.parameters);
            out.word(row.arity.variadic);
        });
        let mut tokens = Vec::new();
        out.table(&file.go_method_sets, |out, row| {
            out.word(symbol(&row.occurrence));
            out.go_method(row, &mut tokens);
        });
        out.table(&tokens, |out, &token| out.word(token));
        out.table(&file.typescript_types, |out, row| {
            out.word(symbol(&row.occurrence));
            out.typescript_type(row);
        });
        out
    }

    fn symbol(&mut self, row: &LineageSymbolRecordV1) {
        self.text(row.occurrence.as_str());
        self.text(row.identity.as_str());
        self.text(&row.qualified_name);
        self.text(&row.simple_name);
        self.text(&row.kind);
        self.text(&row.visibility);
        self.optional(row.signature.as_deref());
        self.word(row.line_span);
        self.word(row.start_line);
        self.word(row.is_async);
        self.span(row.span);
    }

    fn import(&mut self, row: &CodeIndexImportEvidenceV1) {
        self.text(&row.module_specifier);
        self.optional(row.imported_name.as_deref());
        self.optional(row.local_name.as_deref());
        let (scope, restriction) = match &row.reexport_scope {
            None => ("", 0_u64),
            Some(ImportReexportScopeV1::Crate) => ("", 2),
            Some(ImportReexportScopeV1::Super) => ("", 3),
            Some(ImportReexportScopeV1::SelfModule) => ("", 4),
            Some(ImportReexportScopeV1::Module(scope)) => (scope.as_str(), 5),
        };
        self.text(scope);
        self.word(restriction);
        self.word(match row.namespace {
            ImportNamespaceV1::Value => 0_u64,
            ImportNamespaceV1::Type => 1,
            ImportNamespaceV1::SideEffect => 2,
        });
        self.word(row.is_public);
        self.word(row.is_glob);
        self.word(row.module_kind == ImportModuleKindV1::ProjectRelative);
        self.span(row.span);
    }

    fn go_method(&mut self, row: &CodeIndexGoMethodSetRowV1, tokens: &mut Vec<u32>) {
        let embedded = |ty| (slice::from_ref(ty), &[][..]);
        let (kind, generic, name, receiver, (params, results)): (u64, bool, &str, &str, _) =
            match &row.row {
                GoMethodSetRowV1::Field { name } => (90, false, name, "", Default::default()),
                GoMethodSetRowV1::NamedType => (91, false, "", "", Default::default()),
                GoMethodSetRowV1::EmptyInterface => (92, false, "", "", Default::default()),
                GoMethodSetRowV1::GenericInterface => (93, false, "", "", Default::default()),
                GoMethodSetRowV1::Receiver {
                    type_name,
                    method,
                    generic,
                } => {
                    let types = (&method.params[..], &method.results[..]);
                    (94, *generic, &method.name, type_name, types)
                }
                GoMethodSetRowV1::InterfaceMethod { method } => {
                    let types = (&method.params[..], &method.results[..]);
                    (95, false, &method.name, "", types)
                }
                GoMethodSetRowV1::Promotes { embedded: ty } => (96, false, "", "", embedded(ty)),
                GoMethodSetRowV1::Embeds { embedded: ty } => (97, false, "", "", embedded(ty)),
            };
        self.span(row.span);
        self.word(kind);
        self.word(generic);
        self.word(params.len() as u64);
        self.text(name);
        self.text(receiver);
        let first = tokens.len() as u64;
        let mut signature = String::new();
        for ty in params.iter().chain(results) {
            go_type(ty, &mut signature, tokens);
        }
        self.text(&signature);
        self.word(first);
        self.word(tokens.len() as u64);
    }

    fn typescript_type(&mut self, row: &CodeIndexTypeScriptTypeRowV1) {
        let none = SourceSpan {
            start_byte: 0,
            end_byte: 0,
        };
        let (kind, flag, name, imported, span): (u64, bool, &str, &str, _) = match &row.row {
            TypeScriptTypeRowV1::InstanceMethod => (109, false, "", "", none),
            TypeScriptTypeRowV1::CallableReturn { name, promise } => {
                (110, *promise, name, "", none)
            }
            TypeScriptTypeRowV1::ReceiverCall { span, receiver } => match receiver {
                TypeScriptReceiverV1::Named { name, constructor } => {
                    (111, *constructor, name, "", *span)
                }
                TypeScriptReceiverV1::AwaitedFactory { name } => (112, false, name, "", *span),
                TypeScriptReceiverV1::ModuleExport {
                    module_specifier,
                    imported_name,
                } => (113, false, module_specifier, imported_name, *span),
            },
        };
        self.word(kind);
        self.word(flag);
        self.text(name);
        self.text(imported);
        self.span(span);
    }
}

/// A kind, the end of a package name and the end of each token, then a zero
/// row that closes the type.
fn go_type(ty: &GoTypeV1, signature: &mut String, tokens: &mut Vec<u32>) {
    for token in ty {
        let (kind, middle) = match token {
            GoTypeTokenV1::Text(text) => (1, (text, None)),
            GoTypeTokenV1::Local(text) => (2, (text, None)),
            GoTypeTokenV1::Qualified { package, name } => (3, (package, Some(name))),
        };
        signature.push_str(middle.0);
        let split = middle.1.map_or(0, |name| {
            let split = ordinal(signature.len());
            signature.push_str(name);
            split
        });
        tokens.extend([kind, split, ordinal(signature.len())]);
    }
    tokens.extend([0, 0, ordinal(signature.len())]);
}

/// Blood's copy of one indexed file. Every generation that keeps the file
/// shares it. A zero handle names no file.
#[derive(Debug, Default)]
pub struct StoredFile {
    handle: u64,
    bytes: usize,
}

impl StoredFile {
    pub(crate) fn new(file: &IndexedFileV1) -> Result<Arc<Self>, String> {
        let rows = Rows::file(file);
        let mut bytes = 0;
        // SAFETY: Blood copies the borrowed text and words during this call.
        let (handle, trap) = unsafe {
            let handle = td_store_file(
                rows.text.as_ptr(),
                rows.text.len(),
                rows.words.as_ptr(),
                rows.words.len(),
                &mut bytes,
                1,
            );
            (handle, blood_last_trap_code())
        };
        if handle == 0 || trap != 0 {
            return Err(format!("Blood could not store a file (trap {trap})"));
        }
        Ok(Arc::new(Self {
            handle,
            bytes: usize::try_from(bytes).unwrap_or(usize::MAX),
        }))
    }

    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }
}

/// The file handles for a step that runs before the generation is sealed.
pub(crate) fn stored_handles(files: &[Arc<IndexedFileV1>]) -> Vec<u64> {
    files.iter().map(|file| file.stored.handle).collect()
}

/// The rows beside a stored file already decide equality.
impl PartialEq for StoredFile {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}

impl Eq for StoredFile {}

impl Drop for StoredFile {
    fn drop(&mut self) {
        // SAFETY: the last owner releases a handle that only this value holds.
        unsafe { td_release_file(self.handle) }
    }
}

/// The tables of a sealed generation, in canonical order.
pub(crate) struct SealedTables<'a> {
    pub(crate) edges: &'a [StoredEdge],
    pub(crate) imports: &'a [FileRow],
}

/// The `count` symbols of `files` in occurrence order.
pub(crate) fn order_symbols(
    files: &[Arc<IndexedFileV1>],
    count: usize,
) -> Result<Vec<FileRow>, CodeIndexProductionErrorV1> {
    let handles = stored_handles(files);
    let mut rows = vec![FileRow { file: 0, row: 0 }; count];
    // SAFETY: Blood borrows the handles and fills the rows during this call.
    let (status, trap) = unsafe {
        let status = td_order_symbols(
            handles.as_ptr(),
            handles.len(),
            rows.as_mut_ptr(),
            rows.len(),
        );
        (status, blood_last_trap_code())
    };
    match (status, trap) {
        (1, 0) => Ok(rows),
        (2, 0) => Err(SymbolOrderErrorV1::DuplicateOccurrence.into()),
        _ => Err(CodeIndexProductionErrorV1::Contract(format!(
            "Blood could not order the symbols (status {status}, trap {trap})"
        ))),
    }
}

/// Blood's form of one generation.
#[derive(Debug)]
pub(crate) struct StoredGeneration {
    handle: u64,
    bytes: usize,
}

impl StoredGeneration {
    /// Seal `files`, which are in occurrence order, with their ordered symbols
    /// and the relations that bind symbols of different files.
    pub(crate) fn seal(
        id: &str,
        files: &[Arc<IndexedFileV1>],
        symbols: &[FileRow],
        cross: &[CrossEdge],
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        let handles = stored_handles(files);
        let mut stored = [0; 2];
        // SAFETY: Blood copies the borrowed rows and takes its own reference
        // to each file during this call.
        let (sealed, trap) = unsafe {
            let sealed = td_store_generation(
                id.as_ptr(),
                id.len(),
                handles.as_ptr(),
                handles.len(),
                symbols.as_ptr(),
                symbols.len(),
                cross.as_ptr(),
                cross.len(),
                stored.as_mut_ptr(),
                stored.len(),
            );
            (sealed, blood_last_trap_code())
        };
        if !sealed || trap != 0 {
            return Err(CodeIndexProductionErrorV1::Contract(format!(
                "Blood could not seal a generation (trap {trap})"
            )));
        }
        Ok(Self {
            handle: stored[0],
            bytes: usize::try_from(stored[1]).unwrap_or(usize::MAX),
        })
    }

    /// Blood reads this generation through its handle, which stays valid while
    /// this value lives.
    pub(crate) fn handle(&self) -> u64 {
        self.handle
    }

    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }

    /// Lend the sealed tables to `read` for one call.
    pub(crate) fn read<R>(
        &self,
        read: impl FnOnce(&SealedTables<'_>) -> R,
    ) -> Result<R, CodeIndexProductionErrorV1> {
        let mut reading = Reading {
            read: Some(read),
            result: None,
        };
        // SAFETY: the reading outlives this synchronous call, and `lend` has
        // the types it was built from.
        let (status, trap) = unsafe {
            let status = td_read_generation(
                self.handle,
                std::ptr::from_mut(&mut reading) as usize,
                lend_fn(&reading),
            );
            (status, blood_last_trap_code())
        };
        match reading.result {
            Some(Ok(result)) if (status, trap) == (1, 0) => Ok(result),
            Some(Err(panic)) => resume_unwind(panic),
            _ => Err(CodeIndexProductionErrorV1::Contract(format!(
                "Blood could not read a generation (status {status}, trap {trap})"
            ))),
        }
    }
}

impl Drop for StoredGeneration {
    fn drop(&mut self) {
        // SAFETY: the last owner releases a handle that only this value holds.
        unsafe { td_release_generation(self.handle) }
    }
}

struct Reading<F, R> {
    read: Option<F>,
    result: Option<std::thread::Result<R>>,
}

fn lend_fn<F: FnOnce(&SealedTables<'_>) -> R, R>(_: &Reading<F, R>) -> usize {
    lend::<F, R> as *const () as usize
}

unsafe extern "C" fn lend<F: FnOnce(&SealedTables<'_>) -> R, R>(
    context: usize,
    edges: *const StoredEdge,
    edges_len: usize,
    imports: *const FileRow,
    imports_len: usize,
) -> u32 {
    unsafe fn rows<'a, T>(rows: *const T, len: usize) -> &'a [T] {
        if len == 0 {
            return &[];
        }
        // SAFETY: Blood lends initialized rows until this callback returns.
        unsafe { slice::from_raw_parts(rows, len) }
    }
    // SAFETY: `read` lends its exclusive reading for this one callback, and
    // no table outlives it.
    let (reading, tables) = unsafe {
        (
            &mut *(context as *mut Reading<F, R>),
            SealedTables {
                edges: rows(edges, edges_len),
                imports: rows(imports, imports_len),
            },
        )
    };
    let Some(read) = reading.read.take() else {
        return 0;
    };
    let result = catch_unwind(AssertUnwindSafe(|| read(&tables)));
    let status = u32::from(result.is_ok());
    reading.result = Some(result);
    status
}

#[cfg(test)]
mod tests;
