//! Canonical parser-backed evidence retained for one indexed code file.

use std::sync::Arc;

use tracedecay_code_extraction::{
    CallableArityV1, GoMethodSetRowV1, ImportModuleKindV1, ImportNamespaceV1,
    ImportReexportScopeV1, TypeScriptTypeRowV1,
};
use tracedecay_domain::{
    CanonicalRelationEdgeV1, ContentDigest, EdgeKind, FileOccurrenceId, LanguageId,
    RelationEdgeKindV1, SourceSpan, SymbolOccurrenceId, UnmodeledImportShapeV1,
};

use crate::extract::ParseOutcomeV1;
use crate::lineage::LineageSymbolRecordV1;
use crate::stored::StoredFile;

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
}
