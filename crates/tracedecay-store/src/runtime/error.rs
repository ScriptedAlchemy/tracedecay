use thiserror::Error;

/// Validation failures for pure runtime contract DTOs.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum StorageRuntimeContractErrorV1 {
    #[error("{field} must not be empty")]
    Empty { field: &'static str },
    #[error("{field} must be non-zero")]
    Zero { field: &'static str },
    #[error("{field} is not canonical")]
    NonCanonical { field: &'static str },
    #[error("{field} length {actual} exceeds the maximum of {max}")]
    TooLong {
        field: &'static str,
        actual: usize,
        max: usize,
    },
    #[error("{field} value {actual} exceeds the maximum of {max}")]
    LimitExceeded {
        field: &'static str,
        actual: u64,
        max: u64,
    },
    #[error("{field} does not match its canonical shard identity")]
    ShardMismatch { field: &'static str },
    #[error("operation {operation} is incompatible with shard family {shard_family}")]
    OperationScopeMismatch {
        operation: &'static str,
        shard_family: &'static str,
    },
    #[error("{field} does not bind to the request identity")]
    ReceiptBindingMismatch { field: &'static str },
}
