//! Canonical parser-backed evidence retained for one indexed code file.
//!
//! Blood decides which defect a file reports first. Rust lends typed rows by
//! ordinal, compares them, and turns each status into its typed error.

use std::{cmp::Ordering, sync::Arc};

use thiserror::Error;
use tracedecay_code_extraction::{
    CallableArityV1, ExtractedImportEvidenceV1, GoMethodSetRowV1, ImportModuleKindV1,
    ImportNamespaceV1, ImportReexportScopeV1, TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeSnapshotFileV1, ContentDigest, EdgeKind, FileOccurrenceId,
    LanguageId, RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId, UnmodeledImportShapeV1,
};

use super::file_resolution::FileGraph;
use super::{ChunkingFailureV1, canonical_edge_key};
use crate::extract::ParseOutcomeV1;
use crate::lineage::LineageSymbolRecordV1;
use crate::stored::StoredFile;

unsafe extern "C" {
    fn td_validate_artifact(
        counts: *const [usize; 7],
        counts_len: usize,
        rows: *const [u64; 3],
        rows_len: usize,
        context: usize,
        order: usize,
        fault: *mut usize,
        fault_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// The first rule a file's parser rows break.
#[derive(Clone, Copy, Debug, Error, PartialEq, Eq)]
pub enum FileRefusalV1 {
    #[error("import_unordered")]
    ImportUnordered,
    #[error("import_empty_path_or_specifier")]
    ImportEmptyPathOrSpecifier,
    #[error("import_empty_source_span")]
    ImportEmptySourceSpan,
    #[error("import_empty_binding_name")]
    ImportEmptyBindingName,
    #[error("import_authority_mismatch")]
    ImportAuthorityMismatch,
    #[error("import_namespace_mismatch")]
    ImportNamespaceMismatch,
    #[error("import_foreign_file")]
    ImportForeignFile,
    #[error("import_exceeds_file_extent")]
    ImportExceedsFileExtent,
    #[error("symbols_unordered")]
    SymbolsUnordered,
    #[error("file_graph_not_canonical")]
    FileGraphNotCanonical,
    #[error("unresolved_reference_empty_name")]
    UnresolvedReferenceEmptyName,
    #[error("unresolved_reference_empty_span")]
    UnresolvedReferenceEmptySpan,
    #[error("unresolved_reference_missing_anchor")]
    UnresolvedReferenceMissingAnchor,
    #[error("unresolved_references_unordered")]
    UnresolvedReferencesUnordered,
}

/// Pack observations from the lowest bit up.
fn bits(facts: &[bool]) -> u64 {
    facts
        .iter()
        .rev()
        .fold(0, |bits, &fact| bits << 1 | u64::from(fact))
}

/// One file-bound import binding observed directly by the language parser.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeIndexImportEvidenceV1 {
    pub logical_path: String,
    pub module_specifier: String,
    pub imported_name: Option<String>,
    pub local_name: Option<String>,
    pub is_public: bool,
    pub reexport_scope: Option<ImportReexportScopeV1>,
    pub is_glob: bool,
    pub namespace: ImportNamespaceV1,
    pub module_kind: ImportModuleKindV1,
    pub span: SourceSpan,
}

impl CodeIndexImportEvidenceV1 {
    fn from_extracted(row: &ExtractedImportEvidenceV1) -> Self {
        Self {
            logical_path: row.logical_path.clone(),
            module_specifier: row.module_specifier.clone(),
            imported_name: row.imported_name.clone(),
            local_name: row.local_name.clone(),
            is_public: row.is_public,
            reexport_scope: row.reexport_scope.clone(),
            is_glob: row.is_glob,
            namespace: row.namespace,
            module_kind: row.module_kind,
            span: row.span,
        }
    }

    /// Bits 6, 8 and 10 start the imported name, local name and side effect.
    fn facts(&self, path: &str) -> [u64; 3] {
        let binding = |name: &Option<String>| match name.as_deref() {
            None => 0,
            Some("") => 1,
            Some("*") => 2,
            Some(_) => 3_u64,
        };
        let side_effect = self.namespace == ImportNamespaceV1::SideEffect;
        let facts = bits(&[
            !self.logical_path.is_empty(),
            !self.module_specifier.is_empty(),
            self.is_public,
            self.reexport_scope.is_some(),
            self.is_glob,
            self.logical_path == path,
        ]) | binding(&self.imported_name) << 6
            | binding(&self.local_name) << 8
            | u64::from(side_effect) << 10;
        [facts, self.span.start_byte, self.span.end_byte]
    }
}

/// One parser-observed reference the file's own symbol table could not bind.
/// Retained as typed evidence so generation sealing can resolve it against
/// the whole generation's symbol set, where a cross-file target may live.
/// Unqualified ubiquitous names are excluded. Rust receiver-dotted calls
/// remain as limitation evidence even when their receiver type cannot bind,
/// as do Python, Go, Java, and Ruby qualified calls the seal cannot bind.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CodeIndexUnresolvedReferenceV1 {
    pub from_occurrence: SymbolOccurrenceId,
    pub reference_name: String,
    pub kind: RelationEdgeKindV1,
    /// Extraction-attested reference token span when the parser coordinates
    /// identify it; otherwise the referencing symbol's enclosing span.
    pub evidence_span: SourceSpan,
    /// The import shape the extractor could not model for this call site.
    /// While the reference stays unbound it is a disclosed caller gap.
    pub unmodeled_import: Option<UnmodeledImportShapeV1>,
    /// Arguments the call site passes, where the extractor counts them.
    pub argument_count: Option<u32>,
    /// The file defines more than one candidate the call site cannot choose
    /// between, so it is a disclosed caller gap and never binds cross-file.
    pub ambiguous_local: bool,
}

impl CodeIndexUnresolvedReferenceV1 {
    fn facts(&self) -> [u64; 3] {
        let facts = bits(&[
            !self.reference_name.is_empty(),
            self.kind == RelationEdgeKindV1::Calls,
        ]);
        let span = self.evidence_span;
        [facts, span.start_byte, span.end_byte]
    }
}

/// One indexed file. Generations that keep an unchanged file share it.
///
/// Relations hold only kinds the graph can represent; everything else stays a
/// typed abstention rather than a synthetic edge.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IndexedFileV1 {
    pub logical_path: String,
    pub file_occurrence_id: FileOccurrenceId,
    pub content_digest: ContentDigest,
    pub language: LanguageId,
    pub parse_outcome: ParseOutcomeV1,
    /// The parser stopped before the end of the source.
    pub truncated: bool,
    /// Ordered by occurrence.
    pub symbols: Vec<Arc<LineageSymbolRecordV1>>,
    pub edges: Vec<CanonicalRelationEdgeV1>,
    pub edge_abstentions: Vec<CodeIndexEdgeAbstentionV1>,
    pub imports: Vec<CodeIndexImportEvidenceV1>,
    /// References this file could not bind locally. Sealing resolves them
    /// against the whole generation.
    pub unresolved_references: Vec<CodeIndexUnresolvedReferenceV1>,
    /// Declared parameter lists. Sealing binds a call only to an overload that
    /// accepts its arguments.
    pub callable_arities: Vec<CodeIndexCallableArityV1>,
    /// Go receivers and interface methods, from which sealing derives
    /// `Implements` edges.
    pub go_method_sets: Vec<CodeIndexGoMethodSetRowV1>,
    /// TypeScript receivers and return types, from which sealing resolves
    /// instance calls.
    pub typescript_types: Vec<CodeIndexTypeScriptTypeRowV1>,
    /// The same rows in Blood.
    pub(crate) stored: Arc<StoredFile>,
}

/// TypeScript type evidence bound to the owning generation's symbol.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CodeIndexTypeScriptTypeRowV1 {
    pub occurrence: SymbolOccurrenceId,
    pub row: TypeScriptTypeRowV1,
}

/// One Go method-set row bound to its declaring symbol. `span` is that
/// symbol's declaration span, the evidence span of every edge and gap the
/// seal emits for it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CodeIndexGoMethodSetRowV1 {
    pub occurrence: SymbolOccurrenceId,
    pub span: SourceSpan,
    pub row: GoMethodSetRowV1,
}

/// The declared parameter list of one callable symbol.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CodeIndexCallableArityV1 {
    pub occurrence: SymbolOccurrenceId,
    pub arity: CallableArityV1,
}

/// Why one parser relation was not promoted into the canonical graph lane.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum CodeIndexEdgeAbstentionReasonV1 {
    MissingSymbolEndpoint,
    UnsupportedRelationKind,
}

/// A parser-observed edge that remains explicitly unavailable to graph
/// traversal. This preserves the raw limitation without inventing a
/// semantically stronger relation.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct CodeIndexEdgeAbstentionV1 {
    pub source_node_id: String,
    pub target_node_id: String,
    pub kind: EdgeKind,
    pub reason: CodeIndexEdgeAbstentionReasonV1,
}

impl IndexedFileV1 {
    /// Whether some of the file's evidence is missing.
    pub(crate) fn is_incomplete(&self) -> bool {
        self.truncated || matches!(self.parse_outcome, ParseOutcomeV1::Partial { .. })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        file: &CodeSnapshotFileV1,
        language: &LanguageId,
        parse_outcome: ParseOutcomeV1,
        truncated: bool,
        extent: usize,
        symbols: Vec<LineageSymbolRecordV1>,
        graph: FileGraph,
        imports: &[ExtractedImportEvidenceV1],
    ) -> Result<Self, ChunkingFailureV1> {
        let FileGraph {
            edges,
            edge_abstentions,
            mut unresolved_references,
            callable_arities,
            go_method_sets,
            typescript_types,
        } = graph;
        let mut imports = imports
            .iter()
            .map(CodeIndexImportEvidenceV1::from_extracted)
            .collect::<Vec<_>>();
        imports.sort_by(canonical_import_order);
        unresolved_references.sort();
        unresolved_references.dedup();
        let mut indexed = Self {
            logical_path: file.logical_path.clone(),
            file_occurrence_id: file.file_occurrence_id.clone(),
            content_digest: file.content_digest.clone(),
            language: language.clone(),
            parse_outcome,
            truncated,
            symbols: symbols.into_iter().map(Arc::new).collect(),
            edges,
            edge_abstentions,
            imports,
            unresolved_references,
            callable_arities,
            go_method_sets,
            typescript_types,
            stored: Arc::default(),
        };
        indexed.validate(extent)?;
        indexed.stored = StoredFile::new(&indexed).map_err(ChunkingFailureV1::Contract)?;
        Ok(indexed)
    }

    /// Check the parser's rows and the orders that later searches rely on.
    pub(super) fn validate(&self, extent: usize) -> Result<(), ChunkingFailureV1> {
        let types = self.typescript_types.iter().map(|row| match &row.row {
            TypeScriptTypeRowV1::ReceiverCall { span, .. } => [1, span.start_byte, span.end_byte],
            _ => [0; 3],
        });
        let rows = self
            .imports
            .iter()
            .map(|row| row.facts(&self.logical_path))
            .chain(self.unresolved_references.iter().map(|row| row.facts()))
            .chain(types)
            .collect::<Vec<_>>();
        // The field order of Blood's `ArtifactCounts`.
        let counts = [
            self.imports.len(),
            self.unresolved_references.len(),
            self.typescript_types.len(),
            self.symbols.len(),
            self.edges.len(),
            self.edge_abstentions.len(),
            extent,
        ];
        let mut fault = 0;
        // SAFETY: the counts, rows and context outlive this synchronous call,
        // `fault` is one writable word, and Blood retains no pointer.
        let (status, trap) = unsafe {
            let status = td_validate_artifact(
                &counts,
                1,
                rows.as_ptr(),
                rows.len(),
                std::ptr::from_ref(self) as usize,
                order_rows as *const () as usize,
                &mut fault,
                1,
            );
            (status, blood_last_trap_code())
        };
        let refusal = match (status, trap) {
            (1, 0) => return Ok(()),
            (2, 0) => FileRefusalV1::ImportUnordered,
            (3, 0) => FileRefusalV1::ImportEmptyPathOrSpecifier,
            (4, 0) => FileRefusalV1::ImportEmptySourceSpan,
            (5, 0) => FileRefusalV1::ImportEmptyBindingName,
            (6, 0) => FileRefusalV1::ImportAuthorityMismatch,
            (7, 0) => FileRefusalV1::ImportNamespaceMismatch,
            (8, 0) => FileRefusalV1::ImportForeignFile,
            (9, 0) => FileRefusalV1::ImportExceedsFileExtent,
            (10, 0) => FileRefusalV1::SymbolsUnordered,
            (11, 0) => FileRefusalV1::FileGraphNotCanonical,
            (12, 0) => FileRefusalV1::UnresolvedReferenceEmptyName,
            (13, 0) => FileRefusalV1::UnresolvedReferenceEmptySpan,
            (14, 0) => FileRefusalV1::UnresolvedReferenceMissingAnchor,
            (15, 0) => FileRefusalV1::UnresolvedReferencesUnordered,
            _ => {
                return Err(ChunkingFailureV1::Contract(format!(
                    "Blood file check failed at row {fault} (status {status}, trap {trap})"
                )));
            }
        };
        Err(ChunkingFailureV1::Refused(refusal))
    }

    /// Relations 1 to 6 compare two rows of a table, and 7 to 10 a row's
    /// symbol with a symbol row.
    fn compare(&self, relation: u32, left: usize, right: usize) -> Option<Ordering> {
        fn rows<T>(
            rows: &[T],
            (left, right): (usize, usize),
            order: impl Fn(&T, &T) -> Ordering,
        ) -> Option<Ordering> {
            Some(order(rows.get(left)?, rows.get(right)?))
        }
        let at = (left, right);
        let named = match relation {
            1 => return rows(&self.imports, at, canonical_import_order),
            2 => return rows(&self.symbols, at, |a, b| a.occurrence.cmp(&b.occurrence)),
            3 => {
                return rows(&self.edges, at, |a, b| {
                    canonical_edge_key(a).cmp(&canonical_edge_key(b))
                });
            }
            4 => return rows(&self.edge_abstentions, at, Ord::cmp),
            5 => return rows(&self.unresolved_references, at, Ord::cmp),
            6 => return rows(&self.typescript_types, at, Ord::cmp),
            7 => &self.edges.get(left)?.from_occurrence,
            8 => &self.edges.get(left)?.to_occurrence,
            9 => &self.unresolved_references.get(left)?.from_occurrence,
            10 => &self.typescript_types.get(left)?.occurrence,
            _ => return None,
        };
        Some(named.cmp(&self.symbols.get(right)?.occurrence))
    }
}

unsafe extern "C" fn order_rows(context: usize, relation: u32, left: usize, right: usize) -> u32 {
    // SAFETY: the export borrows this file until it returns.
    let file = unsafe { &*(context as *const IndexedFileV1) };
    match file.compare(relation, left, right) {
        Some(Ordering::Less) => 1,
        Some(Ordering::Greater) => 2,
        Some(Ordering::Equal) => 3,
        None => 0,
    }
}

fn canonical_import_order(
    left: &CodeIndexImportEvidenceV1,
    right: &CodeIndexImportEvidenceV1,
) -> Ordering {
    fn key(row: &CodeIndexImportEvidenceV1) -> impl Ord + '_ {
        (
            row.span,
            &row.logical_path,
            &row.module_specifier,
            &row.imported_name,
            &row.local_name,
            (row.is_public, row.is_glob, row.namespace, row.module_kind),
        )
    }
    key(left).cmp(&key(right))
}
