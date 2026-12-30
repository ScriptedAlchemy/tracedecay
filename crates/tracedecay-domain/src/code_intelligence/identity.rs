//! Occurrence identity, source spans, and revision/digest primitives for the
//! query code-intelligence model.
//!
//! Generation-local occurrence identity is exact. Logical identity remains
//! stable only while its declared repository, language, qualified-structure,
//! and source-evidence tuple is unchanged. Extractor enumeration order and
//! mutable line numbers never affect identity.

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

use crate::canonical_text::{
    encode_tagged_lowercase_hex, text_newtype, validate_canonical_identity,
    validate_canonical_string, validate_integrity_digest,
};

text_newtype!(
    validate_canonical_string;
    RepositoryId,
    ProjectId,
    WorktreeId,
    CommitId,
);

text_newtype!(
    validate_canonical_identity;
    CodeGenerationId,
    FileOccurrenceId,
    SymbolOccurrenceId,
    LanguageId,
    GrammarRevision,
    ExtractorRevision,
    ChunkerRevision,
    LanguageRegistryRevision,
);

text_newtype!(
    validate_integrity_digest;
    ContentDigest,
    ManifestDigest,
    SymbolIdentityDigest,
);

impl ContentDigest {
    /// Canonical content identity over byte-exact source.
    ///
    /// This is the single algorithm for content identity. Adapters that need a
    /// content digest without depending on the code-index crate call it
    /// directly rather than re-deriving the encoding.
    pub fn of_bytes(bytes: &[u8]) -> Self {
        Self::new(encode_tagged_lowercase_hex(
            "sha256:",
            &Sha256::digest(bytes),
        ))
        .expect("sha256 hex is a valid content digest")
    }
}

/// Byte range inside one source file. Mutable line numbers are
/// never part of identity.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(deny_unknown_fields)]
#[repr(C)]
pub struct SourceSpan {
    pub start_byte: u64,
    pub end_byte: u64,
}
