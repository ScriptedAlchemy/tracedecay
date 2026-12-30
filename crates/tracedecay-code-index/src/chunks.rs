//! Everything a generation keeps of one file. Blood indexes the parser rows and
//! owns the record, and Rust reads its typed rows from there.

use thiserror::Error;
use tracedecay_domain::{CodeSnapshotFileV1, LanguageDescriptorV1, NodeKind, RepositoryId};

use crate::extract::ExtractedCodeFileV1;
use crate::production::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1};
use crate::stored::StoredFile;

mod artifacts;
mod facts;

pub use super::intake::content_digest;
pub use artifacts::{
    CodeIndexCallableArityV1, CodeIndexEdgeAbstentionReasonV1, CodeIndexEdgeAbstentionV1,
    CodeIndexGoMethodSetRowV1, CodeIndexImportEvidenceV1, CodeIndexTypeScriptTypeRowV1,
    CodeIndexUnresolvedReferenceV1, IndexedFileV1,
};

/// Why a file's evidence was refused. Partial coverage is evidence, not an
/// error.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum ChunkingFailureV1 {
    #[error("file evidence is not canonical: {0}")]
    Refused(String),
    #[error("file indexing contract failed: {0}")]
    Contract(String),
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
    let ExtractedCodeFileV1 {
        artifact,
        parse_outcome,
        parsed_len,
    } = extraction;
    // Unparsed text stays outside every span.
    let parsed = source.get(..parsed_len).ok_or_else(|| {
        ChunkingFailureV1::Contract("parsed prefix is not a UTF-8 boundary".into())
    })?;
    let facts = facts::Facts::new(
        repository.as_str(),
        file,
        descriptor,
        &artifact,
        &parse_outcome,
        parsed_len < source.len(),
    );
    drop(artifact);
    StoredFile::index(&facts.text, &facts.words, parsed, control)?.rows()
}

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

#[cfg(test)]
pub(crate) mod tests;
