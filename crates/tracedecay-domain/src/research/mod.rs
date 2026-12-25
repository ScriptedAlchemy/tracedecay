//! Shared identities and canonical serialization.
//!
//! Each contract family lives in its own submodule; this module re-exports
//! them so `tracedecay_domain::research::Type` is the one import path.

pub mod canonical;
mod canonical_serializer;
mod canonical_sink;
mod canonical_value;

pub mod error;
pub mod id;
pub mod time;

pub use canonical::*;
pub use error::*;
pub use id::*;
pub use time::*;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn ids_reject_invalid_deserialized_values() {
        assert!(serde_json::from_str::<ProjectId>("\"\"").is_err());
        assert!(serde_json::from_str::<ProjectId>("\" project.fixture\"").is_err());
        assert!(serde_json::from_value::<ProjectId>(json!("project\nfixture")).is_err());
        assert!(serde_json::from_value::<ProjectId>(json!("x".repeat(513))).is_err());
        assert_eq!(
            serde_json::from_str::<ProjectId>("\"project.fixture\"")
                .unwrap()
                .as_str(),
            "project.fixture"
        );
    }
}
