//! Blood's form of the typed records. Blood indexes every file and seals the
//! generation, and Rust builds its rows and tables from them until their
//! readers have moved.

use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::slice;
use std::sync::Arc;

use tracedecay_code_extraction::{
    CallableArityV1, GoMethodSetRowV1, GoMethodSignatureV1, GoTypeTokenV1, GoTypeV1,
    ImportModuleKindV1, ImportNamespaceV1, ImportReexportScopeV1, TypeScriptReceiverV1,
    TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeSnapshotFileV1, ContentDigest, EdgeAuthorityV1, EdgeKind,
    FileOccurrenceId, LanguageDescriptorV1, LanguageId, RelationEdgeKindV1, RepositoryId,
    SourceSpan, SymbolIdentityDigest, SymbolOccurrenceId, UnmodeledImportShapeV1, telemetry,
};
use tracedecay_process_resources::resident_memory::ResidentMemoryOperationV1;

use crate::chunks::{
    ChunkingFailureV1, CodeIndexCallableArityV1, CodeIndexEdgeAbstentionReasonV1,
    CodeIndexEdgeAbstentionV1, CodeIndexGoMethodSetRowV1, CodeIndexImportEvidenceV1,
    CodeIndexTypeScriptTypeRowV1, CodeIndexUnresolvedReferenceV1, IndexedFileV1,
};
use crate::extract::ParseOutcomeV1;
use crate::lineage::{LineageSymbolRecordV1, SymbolOrderErrorV1};
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, ConstructionMemoryV1, checkpoint,
};

unsafe extern "C" {
    fn td_index_file(
        repository: *const u8,
        repository_len: usize,
        path: *const u8,
        path_len: usize,
        occurrence: *const u8,
        occurrence_len: usize,
        digest: *const u8,
        digest_len: usize,
        source: *const u8,
        source_len: usize,
        language: u32,
        job: usize,
        context: usize,
        admit: usize,
        answer: *mut u64,
        answer_len: usize,
        message: *mut u8,
        message_len: usize,
    ) -> u32;
    fn td_read_file(handle: u64, context: usize, read: usize) -> u32;
    fn td_release_file(handle: u64);
    fn td_order_symbols(
        files: *const u64,
        files_len: usize,
        rows: *mut FileRow,
        rows_len: usize,
    ) -> u32;
    fn td_relate_generation(
        id: *const u8,
        id_len: usize,
        files: *const u64,
        files_len: usize,
        symbols: *const FileRow,
        symbols_len: usize,
        context: usize,
        admit: usize,
        observe: usize,
        stored: *mut u64,
        stored_len: usize,
    ) -> bool;
    fn td_import_targets(
        generation: u64,
        context: usize,
        admit: usize,
        answers: *mut ImportTarget,
        answers_len: usize,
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
    pub(crate) fn file(self) -> usize {
        self.file as usize
    }

    pub(crate) fn row(self) -> usize {
        self.row as usize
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

/// An observed relation from its extraction tag.
fn observed_relation(tag: u64) -> Option<EdgeKind> {
    Some(match tag {
        8 => EdgeKind::Calls,
        17 => EdgeKind::Extends,
        29 => EdgeKind::Uses,
        30 => EdgeKind::Implements,
        50 => EdgeKind::Receives,
        99 => EdgeKind::TypeOf,
        100 => EdgeKind::Returns,
        101 => EdgeKind::DerivesMacro,
        115 => EdgeKind::Contains,
        116 => EdgeKind::Annotates,
        _ => return None,
    })
}

/// The columns of one file in the order `file_words` writes them. `None` means
/// that they are not the columns of a file.
struct Columns<'a> {
    text: &'a str,
    words: slice::Iter<'a, u64>,
}

impl<'a> Columns<'a> {
    fn word(&mut self) -> Option<u64> {
        self.words.next().copied()
    }

    fn code(&mut self) -> Option<u32> {
        self.word()?.try_into().ok()
    }

    fn flag(&mut self) -> Option<bool> {
        Some(self.word()? != 0)
    }

    fn optional(&mut self) -> Option<Option<&'a str>> {
        let (at, len) = (self.word()?, self.word()?);
        if at == u64::MAX {
            return Some(None);
        }
        let range = usize::try_from(at).ok()?..usize::try_from(at.checked_add(len)?).ok()?;
        Some(Some(self.text.get(range)?))
    }

    fn text(&mut self) -> Option<&'a str> {
        self.optional()?
    }

    fn span(&mut self) -> Option<SourceSpan> {
        Some(SourceSpan {
            start_byte: self.word()?,
            end_byte: self.word()?,
        })
    }

    fn table<T>(&mut self, mut read: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        (0..self.word()?).map(|_| read(self)).collect()
    }

    fn file(mut self, stored: Arc<StoredFile>) -> Option<IndexedFileV1> {
        let logical_path = self.text()?.to_owned();
        let file_occurrence_id = FileOccurrenceId::new(self.text()?).ok()?;
        let content_digest = ContentDigest::new(self.text()?).ok()?;
        let language = LanguageId::new(self.text()?).ok()?;
        let (outcome, reason) = (self.word()?, self.text()?.to_owned());
        let parse_outcome = match outcome {
            1 => ParseOutcomeV1::NotRead { reason },
            3 => ParseOutcomeV1::Complete,
            4 => ParseOutcomeV1::Partial { reason },
            _ => return None,
        };
        let truncated = self.flag()?;
        let symbols = self.table(|row| row.symbol().map(Arc::new))?;
        let occurrence = |ordinal: u32| Some(symbols.get(ordinal as usize)?.occurrence.clone());
        let edges = self.table(|row| {
            Some(CanonicalRelationEdgeV1 {
                from_occurrence: occurrence(row.code()?)?,
                to_occurrence: occurrence(row.code()?)?,
                kind: relation(row.word()?)?,
                authority: *AUTHORITIES.get((row.word()? as usize).checked_sub(1)?)?,
                evidence_span: row.span()?,
            })
        })?;
        let edge_abstentions = self.table(|row| {
            Some(CodeIndexEdgeAbstentionV1 {
                source_node_id: row.text()?.to_owned(),
                target_node_id: row.text()?.to_owned(),
                kind: observed_relation(row.word()?)?,
                reason: if row.flag()? {
                    CodeIndexEdgeAbstentionReasonV1::UnsupportedRelationKind
                } else {
                    CodeIndexEdgeAbstentionReasonV1::MissingSymbolEndpoint
                },
            })
        })?;
        let imports = self.table(|row| row.import(&logical_path))?;
        let unresolved_references = self.table(|row| {
            Some(CodeIndexUnresolvedReferenceV1 {
                from_occurrence: occurrence(row.code()?)?,
                reference_name: row.text()?.to_owned(),
                kind: relation(row.word()?)?,
                evidence_span: row.span()?,
                unmodeled_import: match row.word()? {
                    0 => None,
                    1 => Some(UnmodeledImportShapeV1::BlockGlob),
                    _ => Some(UnmodeledImportShapeV1::InlineModuleGlob),
                },
                argument_count: Some(row.word()?)
                    .filter(|&count| count != u64::MAX)
                    .map(|count| count as u32),
                ambiguous_local: row.flag()?,
            })
        })?;
        let callable_arities = self.table(|row| {
            Some(CodeIndexCallableArityV1 {
                occurrence: occurrence(row.code()?)?,
                arity: CallableArityV1 {
                    parameters: row.code()?,
                    variadic: row.flag()?,
                },
            })
        })?;
        let methods = self.table(|row| Some((occurrence(row.code()?)?, GoColumns::read(row)?)))?;
        let tokens = self.table(Self::code)?;
        let go_method_sets = methods
            .into_iter()
            .map(|(occurrence, row)| {
                Some(CodeIndexGoMethodSetRowV1 {
                    occurrence,
                    span: row.span,
                    row: row.method(&tokens)?,
                })
            })
            .collect::<Option<_>>()?;
        let typescript_types = self.table(|row| {
            Some(CodeIndexTypeScriptTypeRowV1 {
                occurrence: occurrence(row.code()?)?,
                row: row.typescript_type()?,
            })
        })?;
        self.words.as_slice().is_empty().then_some(IndexedFileV1 {
            logical_path,
            file_occurrence_id,
            content_digest,
            language,
            parse_outcome,
            truncated,
            symbols,
            edges,
            edge_abstentions,
            imports,
            unresolved_references,
            callable_arities,
            go_method_sets,
            typescript_types,
            stored,
        })
    }

    fn symbol(&mut self) -> Option<LineageSymbolRecordV1> {
        Some(LineageSymbolRecordV1 {
            occurrence: SymbolOccurrenceId::new(self.text()?).ok()?,
            identity: SymbolIdentityDigest::new(self.text()?).ok()?,
            qualified_name: self.text()?.to_owned(),
            simple_name: self.text()?.to_owned(),
            kind: self.text()?.to_owned(),
            visibility: self.text()?.to_owned(),
            signature: self.optional()?.map(str::to_owned),
            line_span: self.code()?,
            start_line: self.code()?,
            is_async: self.flag()?,
            span: self.span()?,
        })
    }

    fn import(&mut self, path: &str) -> Option<CodeIndexImportEvidenceV1> {
        let module_specifier = self.text()?.to_owned();
        let imported_name = self.optional()?.map(str::to_owned);
        let local_name = self.optional()?.map(str::to_owned);
        let scope = self.text()?;
        let reexport_scope = match self.word()? {
            0 => None,
            2 => Some(ImportReexportScopeV1::Crate),
            3 => Some(ImportReexportScopeV1::Super),
            4 => Some(ImportReexportScopeV1::SelfModule),
            5 => Some(ImportReexportScopeV1::Module(scope.to_owned())),
            _ => return None,
        };
        let namespace = match self.word()? {
            0 => ImportNamespaceV1::Value,
            1 => ImportNamespaceV1::Type,
            2 => ImportNamespaceV1::SideEffect,
            _ => return None,
        };
        Some(CodeIndexImportEvidenceV1 {
            logical_path: path.to_owned(),
            module_specifier,
            imported_name,
            local_name,
            is_public: self.flag()?,
            reexport_scope,
            is_glob: self.flag()?,
            namespace,
            module_kind: if self.flag()? {
                ImportModuleKindV1::ProjectRelative
            } else {
                ImportModuleKindV1::BareModule
            },
            span: self.span()?,
        })
    }

    fn typescript_type(&mut self) -> Option<TypeScriptTypeRowV1> {
        let (kind, flag) = (self.word()?, self.flag()?);
        let (name, imported) = (self.text()?.to_owned(), self.text()?.to_owned());
        let span = self.span()?;
        let receiver = match kind {
            109 => return Some(TypeScriptTypeRowV1::InstanceMethod),
            110 => {
                return Some(TypeScriptTypeRowV1::CallableReturn {
                    name,
                    promise: flag,
                });
            }
            111 => TypeScriptReceiverV1::Named {
                name,
                constructor: flag,
            },
            112 => TypeScriptReceiverV1::AwaitedFactory { name },
            113 => TypeScriptReceiverV1::ModuleExport {
                module_specifier: name,
                imported_name: imported,
            },
            _ => return None,
        };
        Some(TypeScriptTypeRowV1::ReceiverCall { span, receiver })
    }
}

fn relation(bit: u64) -> Option<RelationEdgeKindV1> {
    RELATIONS.get(bit.trailing_zeros() as usize).copied()
}

/// The columns of one Go row. Its types follow in the file's token table.
struct GoColumns<'a> {
    span: SourceSpan,
    kind: u64,
    generic: bool,
    parameters: usize,
    name: &'a str,
    receiver: &'a str,
    signature: &'a str,
    tokens: std::ops::Range<usize>,
}

impl<'a> GoColumns<'a> {
    fn read(row: &mut Columns<'a>) -> Option<Self> {
        Some(Self {
            span: row.span()?,
            kind: row.word()?,
            generic: row.flag()?,
            parameters: row.word()? as usize,
            name: row.text()?,
            receiver: row.text()?,
            signature: row.text()?,
            tokens: row.word()? as usize..row.word()? as usize,
        })
    }

    fn method(self, tokens: &[u32]) -> Option<GoMethodSetRowV1> {
        let name = || self.name.to_owned();
        let mut types = self.types(tokens.get(self.tokens.clone())?)?;
        Some(match self.kind {
            90 => GoMethodSetRowV1::Field { name: name() },
            91 => GoMethodSetRowV1::NamedType,
            92 => GoMethodSetRowV1::EmptyInterface,
            93 => GoMethodSetRowV1::GenericInterface,
            94 | 95 => {
                let results = types.split_off(self.parameters.min(types.len()));
                let method = GoMethodSignatureV1 {
                    name: name(),
                    params: types,
                    results,
                };
                if self.kind == 95 {
                    GoMethodSetRowV1::InterfaceMethod { method }
                } else {
                    GoMethodSetRowV1::Receiver {
                        type_name: self.receiver.to_owned(),
                        method,
                        generic: self.generic,
                    }
                }
            }
            96 => GoMethodSetRowV1::Promotes {
                embedded: types.pop()?,
            },
            97 => GoMethodSetRowV1::Embeds {
                embedded: types.pop()?,
            },
            _ => return None,
        })
    }

    /// A kind, the end of a package name and the end of each token, then a zero
    /// row that closes the type.
    fn types(&self, tokens: &[u32]) -> Option<Vec<GoTypeV1>> {
        let mut types = Vec::new();
        let mut open = GoTypeV1::new();
        let mut start = 0;
        for &[kind, middle, end] in tokens.as_chunks::<3>().0 {
            let (middle, end) = (middle as usize, end as usize);
            let text = |from: usize, to: usize| Some(self.signature.get(from..to)?.to_owned());
            match kind {
                0 => types.push(std::mem::take(&mut open)),
                1 => open.push(GoTypeTokenV1::Text(text(start, end)?)),
                2 => open.push(GoTypeTokenV1::Local(text(start, end)?)),
                _ => open.push(GoTypeTokenV1::Qualified {
                    package: text(start, middle)?,
                    name: text(middle, end)?,
                }),
            }
            start = end;
        }
        Some(types)
    }
}

/// Blood's copy of one indexed file. Every generation that keeps the file
/// shares it. A zero handle names no file.
#[derive(Debug, Default)]
pub struct StoredFile {
    handle: u64,
    bytes: usize,
}

impl StoredFile {
    /// Read, extract and index one file of a snapshot.
    pub(crate) fn index(
        repository: &RepositoryId,
        file: &CodeSnapshotFileV1,
        source: &str,
        descriptor: &LanguageDescriptorV1,
        operation: &ResidentMemoryOperationV1,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Arc<Self>, CodeIndexProductionErrorV1> {
        let _span = telemetry::span("code_index.file.index");
        let mut indexing = Indexing {
            control,
            memory: ConstructionMemoryV1::new(operation.clone())?,
            failure: None,
        };
        let repository = repository.as_str();
        let occurrence = file.file_occurrence_id.as_str();
        let digest = file.content_digest.as_str();
        let mut answer = [0; 2];
        let mut message = [0; 512];
        // SAFETY: Blood borrows every text and the indexing context for this
        // synchronous call alone, and the outputs are disjoint. The control
        // keeps the job's cell alive.
        let (status, trap) = unsafe {
            let status = td_index_file(
                repository.as_ptr(),
                repository.len(),
                file.logical_path.as_ptr(),
                file.logical_path.len(),
                occurrence.as_ptr(),
                occurrence.len(),
                digest.as_ptr(),
                digest.len(),
                source.as_ptr(),
                source.len(),
                descriptor.ordinal,
                control.job(),
                std::ptr::from_mut(&mut indexing) as usize,
                admit as *const () as usize,
                answer.as_mut_ptr(),
                answer.len(),
                message.as_mut_ptr(),
                message.len(),
            );
            (status, blood_last_trap_code())
        };
        let [handle, bytes] = answer;
        let message = || {
            let message = &message[..message.len().min(handle as usize)];
            String::from_utf8_lossy(message).into_owned()
        };
        match (status, trap, indexing.failure) {
            (_, _, Some(failure)) => Err(failure),
            (1, 0, None) => Ok(Arc::new(Self {
                handle,
                bytes: usize::try_from(bytes).unwrap_or(usize::MAX),
            })),
            (2, 0, None) => {
                // The parser saw the job stop before this host was asked.
                checkpoint(control)?;
                Err(CodeIndexProductionErrorV1::Parse(
                    "Tree-sitter parsing was stopped".to_owned(),
                ))
            }
            (3, 0, None) => Err(ChunkingFailureV1::Refused(message()).into()),
            (4, 0, None) => Err(CodeIndexProductionErrorV1::Parse(message())),
            _ => Err(ChunkingFailureV1::Contract(format!(
                "Blood could not index a file (status {status}, trap {trap})"
            ))
            .into()),
        }
    }

    /// The typed rows of this file.
    pub(crate) fn rows(self: Arc<Self>) -> Result<IndexedFileV1, CodeIndexProductionErrorV1> {
        let handle = self.handle;
        let mut reading = Reading {
            read: Some(|text: &[u8], words: &[u64]| {
                Columns {
                    text: std::str::from_utf8(text).ok()?,
                    words: words.iter(),
                }
                .file(self)
            }),
            result: None,
        };
        // SAFETY: the reading outlives this synchronous call, and `lend_file`
        // has the types it was built from.
        let (status, trap) = unsafe {
            let status = td_read_file(
                handle,
                std::ptr::from_mut(&mut reading) as usize,
                lend_file_fn(&reading),
            );
            (status, blood_last_trap_code())
        };
        match reading.result {
            Some(Ok(Some(file))) if (status, trap) == (1, 0) => Ok(file),
            Some(Err(panic)) => resume_unwind(panic),
            _ => Err(ChunkingFailureV1::Contract(format!(
                "Blood could not read a file (status {status}, trap {trap})"
            ))
            .into()),
        }
    }

    /// Valid as long as this value lives.
    pub fn handle(&self) -> u64 {
        self.handle
    }

    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }
}

struct Indexing<'a> {
    control: &'a dyn CodeIndexExecutionControlV1,
    memory: ConstructionMemoryV1,
    failure: Option<CodeIndexProductionErrorV1>,
}

/// Zero bytes ask whether to go on. Others are the workspace that Blood holds.
unsafe extern "C" fn admit(context: usize, bytes: u64) -> u32 {
    // SAFETY: Blood serializes these calls over the exclusively lent context.
    let indexing = unsafe { &mut *(context as *mut Indexing<'_>) };
    let admitted = catch_unwind(AssertUnwindSafe(|| match bytes {
        0 => checkpoint(indexing.control),
        bytes => indexing.memory.resize(bytes),
    }));
    indexing.failure = admitted
        .unwrap_or_else(|_| Err(ChunkingFailureV1::Contract("file check panicked".into()).into()))
        .err();
    u32::from(indexing.failure.is_none())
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

/// What Blood asks while it resolves references.
pub(crate) enum SealStep {
    /// Whether to go on.
    Check,
    /// Whether it may hold this many bytes in total.
    Hold(u64),
    /// Whether to go on after the references of one more file are decided.
    File,
}

type Ask<'a> = dyn FnMut(SealStep) -> Result<(), CodeIndexProductionErrorV1> + 'a;

/// Keeps the first refusal, because Blood only learns that it has to stop.
struct Asking<'a, 'b> {
    ask: &'a mut Ask<'b>,
    failure: Option<CodeIndexProductionErrorV1>,
}

/// # Safety
/// `context` is the live `Asking` of the running call, which Blood uses from one
/// thread at a time.
unsafe fn answer(context: usize, step: SealStep) -> u32 {
    // SAFETY: guaranteed by the caller.
    let asking = unsafe { &mut *(context as *mut Asking<'_, '_>) };
    if asking.failure.is_none() {
        asking.failure = catch_unwind(AssertUnwindSafe(|| (asking.ask)(step)))
            .unwrap_or_else(|_| {
                Err(CodeIndexProductionErrorV1::Contract(
                    "resolution callback panicked".to_owned(),
                ))
            })
            .err();
    }
    u32::from(asking.failure.is_none())
}

unsafe extern "C" fn admit_relations(context: usize, bytes: u64) -> u32 {
    let step = match bytes {
        0 => SealStep::Check,
        bytes => SealStep::Hold(bytes),
    };
    // SAFETY: Blood passes on the context that `asked` lent.
    unsafe { answer(context, step) }
}

unsafe extern "C" fn observe(context: usize) -> u32 {
    // SAFETY: as in `admit_relations`.
    unsafe { answer(context, SealStep::File) }
}

/// Run one export that may ask. Its caller's refusal is the error.
fn asked(
    operation: &str,
    ask: &mut Ask<'_>,
    export: impl FnOnce(usize) -> bool,
) -> Result<(), CodeIndexProductionErrorV1> {
    let mut asking = Asking { ask, failure: None };
    let done = export(std::ptr::from_mut(&mut asking) as usize);
    // SAFETY: reads the trap of the export that just returned on this thread.
    let trap = unsafe { blood_last_trap_code() };
    match asking.failure {
        Some(error) => Err(error),
        None if done && trap == 0 => Ok(()),
        None => Err(CodeIndexProductionErrorV1::Contract(format!(
            "Blood could not {operation} (trap {trap})"
        ))),
    }
}

/// Where one import leads. `u32::MAX` stands for an absent file or symbol.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct ImportTarget {
    checked: u32,
    file: u32,
    symbol: u32,
}

impl ImportTarget {
    /// Whether a lookup covers the import.
    pub(crate) fn checked(&self) -> bool {
        self.checked != 0
    }

    pub(crate) fn file(&self) -> Option<usize> {
        (self.file != u32::MAX).then_some(self.file as usize)
    }

    pub(crate) fn symbol(&self) -> Option<usize> {
        (self.symbol != u32::MAX).then_some(self.symbol as usize)
    }
}

/// Blood's form of one generation.
#[derive(Debug)]
pub(crate) struct StoredGeneration {
    handle: u64,
    bytes: usize,
}

impl StoredGeneration {
    /// Resolve what `files` left open and seal them with their relations. The
    /// files and `symbols` are in occurrence order.
    pub(crate) fn seal(
        id: &str,
        files: &[Arc<IndexedFileV1>],
        symbols: &[FileRow],
        ask: &mut Ask<'_>,
    ) -> Result<Self, CodeIndexProductionErrorV1> {
        let handles = stored_handles(files);
        let mut stored = [0; 2];
        asked("seal a generation", ask, |context| {
            // SAFETY: Blood copies the borrowed rows, takes its own reference to
            // each file and uses the context only during this call.
            unsafe {
                td_relate_generation(
                    id.as_ptr(),
                    id.len(),
                    handles.as_ptr(),
                    handles.len(),
                    symbols.as_ptr(),
                    symbols.len(),
                    context,
                    admit_relations as *const () as usize,
                    observe as *const () as usize,
                    stored.as_mut_ptr(),
                    stored.len(),
                )
            }
        })?;
        Ok(Self {
            handle: stored[0],
            bytes: usize::try_from(stored[1]).unwrap_or(usize::MAX),
        })
    }

    /// Where each of the `count` imports leads, in the order of the import table.
    pub(crate) fn import_targets(
        &self,
        count: usize,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Vec<ImportTarget>, CodeIndexProductionErrorV1> {
        let mut targets = vec![ImportTarget::default(); count];
        asked("resolve imports", &mut |_| checkpoint(control), |context| {
            // SAFETY: Blood fills the rows and uses the context only during
            // this call, and this value keeps the handle live.
            unsafe {
                td_import_targets(
                    self.handle,
                    context,
                    admit_relations as *const () as usize,
                    targets.as_mut_ptr(),
                    targets.len(),
                )
            }
        })?;
        Ok(targets)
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

/// The rows that Blood lends for one callback.
unsafe fn lent<'a, T>(rows: *const T, len: usize) -> &'a [T] {
    if len == 0 {
        return &[];
    }
    // SAFETY: Blood lends initialized rows until the callback returns.
    unsafe { slice::from_raw_parts(rows, len) }
}

fn lend_file_fn<F: FnOnce(&[u8], &[u64]) -> R, R>(_: &Reading<F, R>) -> usize {
    lend_file::<F, R> as *const () as usize
}

unsafe extern "C" fn lend_file<F: FnOnce(&[u8], &[u64]) -> R, R>(
    context: usize,
    text: *const u8,
    text_len: usize,
    words: *const u64,
    words_len: usize,
) -> u32 {
    // SAFETY: `rows` lends its exclusive reading for this one callback, and no
    // column outlives it.
    let (reading, text, words) = unsafe {
        (
            &mut *(context as *mut Reading<F, R>),
            lent(text, text_len),
            lent(words, words_len),
        )
    };
    let Some(read) = reading.read.take() else {
        return 0;
    };
    let result = catch_unwind(AssertUnwindSafe(|| read(text, words)));
    let status = u32::from(result.is_ok());
    reading.result = Some(result);
    status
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
    // SAFETY: `read` lends its exclusive reading for this one callback, and
    // no table outlives it.
    let (reading, tables) = unsafe {
        (
            &mut *(context as *mut Reading<F, R>),
            SealedTables {
                edges: lent(edges, edges_len),
                imports: lent(imports, imports_len),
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
pub(crate) mod tests;
