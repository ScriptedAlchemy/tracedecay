use thiserror::Error;

/// Validation failures for pure research-domain values.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum DomainError {
    #[error("{field} must not be empty")]
    Empty { field: &'static str },
    #[error("{field} is not canonical")]
    NonCanonical { field: &'static str },
    #[error("{field} contains a duplicate identity")]
    DuplicateId { field: &'static str },
    #[error("{field} references an unknown identity")]
    UnknownReference { field: &'static str },
    #[error("canonical serialization failed: {0}")]
    CanonicalSerialization(String),
}
