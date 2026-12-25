//! Shared identities, canonical serialization and sanitization receipts.
//!
//! Each contract family lives in its own submodule; this module re-exports
//! them so `tracedecay_domain::research::Type` is the one import path.

pub mod canonical;
mod canonical_serializer;
mod canonical_sink;
mod canonical_value;

pub mod error;
pub mod evidence;
pub mod id;
pub mod retention;
pub mod time;

pub use canonical::*;
pub use error::*;
pub use evidence::*;
pub use id::*;
pub use retention::*;
pub use time::*;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn ids_reject_invalid_deserialized_values() {
        assert!(serde_json::from_str::<ShardId>("\"\"").is_err());
        assert!(serde_json::from_str::<ShardId>("\" shard.fixture\"").is_err());
        assert!(serde_json::from_value::<ShardId>(json!("shard\nfixture")).is_err());
        assert!(serde_json::from_value::<ShardId>(json!("x".repeat(513))).is_err());
        assert_eq!(
            serde_json::from_str::<ShardId>("\"shard.fixture\"")
                .unwrap()
                .as_str(),
            "shard.fixture"
        );
    }

    #[test]
    fn constrained_anchor_collections_reject_empty_and_duplicates() {
        type Anchors = NonEmptyUniqueVec<RetrievalAnchorId>;

        assert!(serde_json::from_value::<Anchors>(json!([])).is_err());
        assert!(serde_json::from_value::<Anchors>(json!(["retrieval.a", "retrieval.a"])).is_err());

        let anchors =
            serde_json::from_value::<Anchors>(json!(["retrieval.a", "retrieval.b"])).unwrap();
        assert_eq!(anchors.len(), 2);
        assert_eq!(anchors[0].as_str(), "retrieval.a");
    }

    #[test]
    fn sanitization_safety_requires_an_explicit_receipt_proof_boundary() {
        assert!(serde_json::from_value::<LogSafeText>(json!("raw text")).is_err());
        assert!(serde_json::from_value::<SanitizedTextV1>(json!("raw text")).is_err());
        assert!(serde_json::from_value::<SanitizationProofV1>(json!("raw proof")).is_err());
        assert!(
            serde_json::from_value::<SanitizationProofV1>(json!({
                "receipt_id": "fixture.sanitization-receipt",
                "sanitizer_version": "fixture.sanitizer.v1"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<LogSafeText>(json!({ "value": "missing receipt" })).is_err()
        );

        let value = evidence::test_fixtures::log_safe_text("receipt-bound text");
        let serialized = serde_json::to_value(&value).unwrap();
        assert_eq!(
            serialized["receipt"]["receipt_id"],
            json!("fixture.sanitization-receipt")
        );
        assert!(serde_json::from_value::<LogSafeText>(serialized).is_err());
    }
}
