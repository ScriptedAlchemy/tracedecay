//! Everything a generation keeps of one file. Blood reads the source and owns
//! the record, and Rust reads its typed rows from there.

use thiserror::Error;
use tracedecay_domain::NodeKind;

mod artifacts;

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
