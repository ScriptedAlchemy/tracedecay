//! Wire and digest stability for the string-identity newtype families.
//!
//! These identities are `#[serde(transparent)]` and feed canonical digests, so
//! any change to how they are declared has to leave both the serialized form
//! and the digest over them byte-identical. One representative per family is
//! pinned here; the digest is the SHA-256 of the identities as a JSON array of
//! strings, computed independently of this crate.

use tracedecay_domain::code_intelligence::{CodeGenerationId, ContentDigest};
use tracedecay_domain::configuration::UserProfileId;
use tracedecay_domain::research::{DomainError, EntityId, canonical_sha256};

/// Every family serializes as the bare string, with no wrapper object.
#[test]
fn identity_families_serialize_transparently() {
    let cases: Vec<(String, &str)> = vec![
        (
            serde_json::to_string(&EntityId::new("entity-1").unwrap()).unwrap(),
            "\"entity-1\"",
        ),
        (
            serde_json::to_string(&CodeGenerationId::new("gen-1").unwrap()).unwrap(),
            "\"gen-1\"",
        ),
        (
            serde_json::to_string(&UserProfileId::new("profile-1").unwrap()).unwrap(),
            "\"profile-1\"",
        ),
    ];
    for (actual, expected) in cases {
        assert_eq!(actual, expected);
    }
}

/// A canonical digest taken over one identity from each family. A change to
/// the declaration that altered the serialized bytes would move these.
#[test]
fn identity_families_digest_is_stable() {
    let digest = canonical_sha256(&(
        EntityId::new("entity-1").unwrap(),
        CodeGenerationId::new("gen-1").unwrap(),
        UserProfileId::new("profile-1").unwrap(),
    ))
    .unwrap();
    assert_eq!(
        digest.as_str(),
        "sha256:ce15bad543e467611bf917557ef0834cdc4a43f27a7192b44d016652632ee0b2"
    );
}

/// Derived identities that run real digest material through the shared hex
/// encoder. The expected values are the SHA-256 of the documented pre-image, computed
/// independently, so this fails if either the digest material or the encoding
/// moves.
///
/// `ContentDigest::of_bytes` hashes the payload alone:
///
/// ```text
/// printf 'tracedecay' | sha256sum
/// ```
#[test]
fn derived_identities_match_their_independent_pre_image() {
    assert_eq!(
        ContentDigest::of_bytes(b"tracedecay").as_str(),
        "sha256:2d9273d4038f6fb8310e342aee294267d0ba54b30789d748b257bbc814d25e40"
    );
}

/// The rejection boundary is unchanged: empty, untrimmed, control-bearing, and
/// over-long values stay rejected, and a 512-byte value stays accepted.
#[test]
fn identity_families_reject_the_same_values() {
    for bad in ["", " lead", "trail ", "in\tner", "\u{7f}"] {
        let empty = bad.is_empty();
        let domain = |field: &'static str| {
            if empty {
                DomainError::Empty { field }
            } else {
                DomainError::NonCanonical { field }
            }
        };
        assert_eq!(
            EntityId::new(bad).unwrap_err(),
            domain("EntityId"),
            "{bad:?}"
        );
        assert_eq!(
            CodeGenerationId::new(bad).unwrap_err(),
            DomainError::NonCanonical {
                field: "CodeGenerationId"
            },
            "{bad:?}"
        );
        assert_eq!(
            UserProfileId::new(bad).unwrap_err(),
            domain("user profile id"),
            "{bad:?}"
        );
    }
    let accepted = "x".repeat(512);
    assert_eq!(
        EntityId::new(accepted.clone())
            .expect("512-byte identity")
            .as_str(),
        accepted
    );
    assert_eq!(
        EntityId::new("x".repeat(513)).unwrap_err(),
        DomainError::NonCanonical { field: "EntityId" }
    );
    assert_eq!(
        UserProfileId::new(accepted.clone())
            .expect("512-byte profile id")
            .as_str(),
        accepted
    );
    assert_eq!(
        UserProfileId::new("x".repeat(513)).unwrap_err(),
        DomainError::NonCanonical {
            field: "user profile id"
        }
    );
}
