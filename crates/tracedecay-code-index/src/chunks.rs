//! Everything a generation keeps of one file: its symbols with the source they
//! show, the relations its own declarations bind, and what the generation
//! still has to resolve against other files.

use thiserror::Error;
use tracedecay_domain::{
    CanonicalRelationEdgeV1, CodeSnapshotFileV1, DomainError, Edge, EdgeKind, LanguageDescriptorV1,
    NodeKind, RelationEdgeKindV1, RepositoryId, SourceSpan, SymbolIdentityDigest,
    SymbolOccurrenceId,
};

use crate::extract::ExtractedCodeFileV1;
use crate::lineage::LineageSymbolRecordV1;
use crate::production::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1, checkpoint};

mod artifacts;
mod file_resolution;
mod spans;
mod symbols;

use file_resolution::resolve_file_references;

pub use super::intake::content_digest;
pub use artifacts::{
    CodeIndexCallableArityV1, CodeIndexEdgeAbstentionReasonV1, CodeIndexEdgeAbstentionV1,
    CodeIndexGoMethodSetRowV1, CodeIndexImportEvidenceV1, CodeIndexTypeScriptTypeRowV1,
    CodeIndexUnresolvedReferenceV1, FileRefusalV1, IndexedFileV1,
};

/// Why a file's evidence was refused. Partial coverage is evidence, not an
/// error.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ChunkingFailureV1 {
    #[error("file evidence is not canonical: {0}")]
    Refused(FileRefusalV1),
    #[error("file indexing contract failed: {0}")]
    Contract(String),
}

impl From<DomainError> for ChunkingFailureV1 {
    fn from(error: DomainError) -> Self {
        Self::Contract(error.to_string())
    }
}

/// One extracted symbol reduced to identity-stable facts.
struct SymbolRow {
    node_id: String,
    span: SourceSpan,
    name: String,
    qualified_name: String,
    kind: String,
    visibility: String,
    line_span: u32,
    start_line: u32,
    signature: Option<String>,
    is_async: bool,
    parent: Option<usize>,
    identity: SymbolIdentityDigest,
    occurrence: SymbolOccurrenceId,
}

impl SymbolRow {
    fn record(&self, span: SourceSpan) -> LineageSymbolRecordV1 {
        LineageSymbolRecordV1 {
            occurrence: self.occurrence.clone(),
            identity: self.identity.clone(),
            qualified_name: self.qualified_name.clone(),
            simple_name: self.name.clone(),
            kind: self.kind.clone(),
            visibility: self.visibility.clone(),
            line_span: self.line_span,
            start_line: self.start_line,
            signature: self.signature.clone(),
            is_async: self.is_async,
            span,
        }
    }
}

/// Index one admitted file from the parser rows of `source`.
pub(crate) fn index_file(
    repository: &RepositoryId,
    file: &CodeSnapshotFileV1,
    source: &str,
    extraction: ExtractedCodeFileV1,
    descriptor: &LanguageDescriptorV1,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<IndexedFileV1, CodeIndexProductionErrorV1> {
    let _span = tracedecay_domain::telemetry::span("code_index.file.index");
    checkpoint(control)?;
    let ExtractedCodeFileV1 {
        artifact,
        parse_outcome,
        parsed_len,
    } = extraction;
    let truncated = parsed_len < source.len();
    // Unparsed text stays outside every span.
    let source = source.get(..parsed_len).ok_or_else(|| {
        ChunkingFailureV1::Contract("parsed prefix is not a UTF-8 boundary".into())
    })?;
    let result = &artifact.result;
    let offsets = spans::line_offsets(source)?;
    let rows = symbols::symbol_rows(
        repository.as_str(),
        file,
        &result.nodes,
        &offsets,
        source.len() as u64,
    )?;
    let symbols = spans::published_symbols(
        source,
        &offsets,
        &rows,
        descriptor.stable_member_spans,
        control,
    )?;
    let graph = resolve_file_references(
        descriptor.language.as_str(),
        source,
        &offsets,
        &rows,
        file_resolution::FileInputs {
            edges: &result.edges,
            callable_arities: &artifact.callable_arities,
            go_method_sets: &artifact.go_method_sets,
            typescript_types: &artifact.typescript_types,
            imports: &artifact.imports,
            unresolved: &result.unresolved_refs,
        },
    )?;
    checkpoint(control)?;
    Ok(IndexedFileV1::new(
        file,
        &descriptor.language,
        parse_outcome,
        truncated,
        source.len(),
        symbols,
        graph,
        &artifact.imports,
    )?)
}

const TYPESCRIPT_COMPUTED_RECEIVER: &str = "<computed>.";

/// Languages whose files import through TypeScript/JavaScript module syntax.
pub(crate) fn is_typescript_family(language: &str) -> bool {
    matches!(
        language,
        "typescript" | "tsx" | "javascript" | "astro" | "svelte"
    )
}

/// Whether a TypeScript declaration is a constant of the module itself. Its
/// qualified name is the file's path and its own name.
pub(crate) fn is_module_constant(kind: &str, qualified_name: &str) -> bool {
    kind == NodeKind::Const.as_str() && qualified_name.matches("::").count() == 1
}

// Blood indexes the compatibility mask by the relation discriminant.
const _: () = {
    assert!(RelationEdgeKindV1::Calls as u64 == 0);
    assert!(RelationEdgeKindV1::Uses as u64 == 1);
    assert!(RelationEdgeKindV1::TypeOf as u64 == 2);
    assert!(RelationEdgeKindV1::Contains as u64 == 3);
    assert!(RelationEdgeKindV1::Implements as u64 == 4);
    assert!(RelationEdgeKindV1::Extends as u64 == 5);
    assert!(RelationEdgeKindV1::Annotates as u64 == 6);
    assert!(RelationEdgeKindV1::Returns as u64 == 7);
    assert!(RelationEdgeKindV1::Receives as u64 == 8);
};

fn canonical_relation_kind(kind: &EdgeKind) -> Option<RelationEdgeKindV1> {
    match kind {
        EdgeKind::Contains => Some(RelationEdgeKindV1::Contains),
        EdgeKind::Calls => Some(RelationEdgeKindV1::Calls),
        EdgeKind::Uses => Some(RelationEdgeKindV1::Uses),
        EdgeKind::Implements => Some(RelationEdgeKindV1::Implements),
        EdgeKind::TypeOf => Some(RelationEdgeKindV1::TypeOf),
        EdgeKind::Extends => Some(RelationEdgeKindV1::Extends),
        EdgeKind::Annotates => Some(RelationEdgeKindV1::Annotates),
        EdgeKind::Returns => Some(RelationEdgeKindV1::Returns),
        EdgeKind::Receives => Some(RelationEdgeKindV1::Receives),
        EdgeKind::DerivesMacro => None,
    }
}

fn edge_abstention(
    edge: &Edge,
    reason: CodeIndexEdgeAbstentionReasonV1,
) -> CodeIndexEdgeAbstentionV1 {
    CodeIndexEdgeAbstentionV1 {
        source_node_id: edge.source.clone(),
        target_node_id: edge.target.clone(),
        kind: edge.kind,
        reason,
    }
}

pub(crate) fn canonical_edge_key(
    edge: &CanonicalRelationEdgeV1,
) -> (
    &SymbolOccurrenceId,
    &SymbolOccurrenceId,
    RelationEdgeKindV1,
    u64,
    u64,
) {
    (
        &edge.from_occurrence,
        &edge.to_occurrence,
        edge.kind,
        edge.evidence_span.start_byte,
        edge.evidence_span.end_byte,
    )
}

#[cfg(test)]
mod tests;
