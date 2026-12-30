use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};

use crate::canonical_text::{text_newtype, validate_canonical_string, validate_integrity_digest};

text_newtype!(
    validate_canonical_string;
    RepositoryId,
    ProjectId,
    WorktreeId,
    RefId,
    CommitId,
);

text_newtype!(
    validate_integrity_digest;
    ManifestDigest,
);
