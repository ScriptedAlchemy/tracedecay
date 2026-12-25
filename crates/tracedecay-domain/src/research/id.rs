use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};

use super::error::DomainError;

pub(crate) use crate::canonical_text::validate_canonical_string;

use crate::canonical_text::validated_string_newtype;

/// Reject values that are not an algorithm-tagged, lowercase-hex integrity
/// digest: `sha256:`/`blake3:` over 64 hex characters, `sha512:` over 128.
///
/// Every digest newtype in the domain, research, code-intelligence, and
/// retrieval alike, accepts and rejects exactly this set.
pub(crate) fn validate_integrity_digest(
    value: &str,
    field: &'static str,
) -> Result<(), DomainError> {
    if value.is_empty() {
        return Err(DomainError::Empty { field });
    }

    let valid = value
        .split_once(':')
        .and_then(|(algorithm, encoded)| {
            let expected_len = match algorithm {
                "sha256" | "blake3" => 64,
                "sha512" => 128,
                _ => return None,
            };
            Some(crate::canonical_text::is_lowercase_hex(
                encoded,
                expected_len,
            ))
        })
        .unwrap_or(false);

    if !valid {
        return Err(DomainError::NonCanonical { field });
    }
    Ok(())
}

/// Emit the constructor, accessor, validator, and conversions shared by every
/// arm of [`digest_id!`].
macro_rules! digest_id_body {
    ($name:ident, $error:ty, $map:path) => {
        impl $name {
            pub fn new(value: impl Into<String>) -> Result<Self, $error> {
                let value = value.into();
                $crate::research::id::validate_integrity_digest(&value, stringify!($name))
                    .map_err($map)?;
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }

            /// Hex body when this digest is `sha256:`-tagged.
            ///
            /// `None` for `blake3:` / `sha512:` values, which integrity
            /// digests also accept.
            pub fn hex_suffix(&self) -> Option<&str> {
                $crate::canonical_text::sha256_hex_suffix(self.as_str())
            }

            pub fn validate(&self) -> Result<(), $error> {
                $crate::research::id::validate_integrity_digest(&self.0, stringify!($name))
                    .map_err($map)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: Deserializer<'de>,
            {
                Self::new(String::deserialize(deserializer)?).map_err(serde::de::Error::custom)
            }
        }

        impl TryFrom<String> for $name {
            type Error = $error;

            fn try_from(value: String) -> Result<Self, Self::Error> {
                Self::new(value)
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(&self.0)
            }
        }
    };
}

/// Declare one or more algorithm-tagged integrity-digest newtypes.
///
/// `$error` is the contract error the constructors surface and `$map` converts
/// the shared [`validate_integrity_digest`] failure into it, so modules that
/// already speak [`DomainError`] pass `std::convert::identity`. The `@schema`
/// arm additionally derives `JsonSchema`.
macro_rules! digest_id {
    (@schema $error:ty, $map:path; $($name:ident),+ $(,)?) => {$(
        #[doc = concat!("Strongly typed algorithm-tagged integrity digest: `", stringify!($name), "`.")]
        #[derive(Clone, Debug, Serialize, JsonSchema, PartialEq, Eq, PartialOrd, Ord, Hash)]
        #[serde(transparent)]
        pub struct $name(String);

        $crate::research::id::digest_id_body!($name, $error, $map);
    )+};

    ($error:ty, $map:path; $($name:ident),+ $(,)?) => {$(
        #[doc = concat!("Strongly typed algorithm-tagged integrity digest: `", stringify!($name), "`.")]
        #[derive(Clone, Debug, Serialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
        #[serde(transparent)]
        pub struct $name(String);

        $crate::research::id::digest_id_body!($name, $error, $map);
    )+};
}

pub(crate) use digest_id;
pub(crate) use digest_id_body;

validated_string_newtype!(
    schema,
    DomainError,
    validate_canonical_string;
    RepositoryId,
    ProjectId,
    WorktreeId,
    RefId,
    CommitId,
    TreeId,
    ComponentVersion,
);

digest_id!(
    @schema DomainError, std::convert::identity;
    ManifestDigest,
);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integrity_digest_types_accept_supported_algorithms() {
        let sha256 = format!("sha256:{}", "a".repeat(64));
        let sha512 = format!("sha512:{}", "b".repeat(128));
        let blake3 = format!("blake3:{}", "c".repeat(64));

        assert!(ManifestDigest::new(&sha256).is_ok());
        assert_eq!(
            ManifestDigest::new(&sha256)
                .expect("sha256 digest")
                .hex_suffix(),
            Some(sha256.as_str().get(7..).expect("sha256 tag"))
        );
        assert!(
            ManifestDigest::new(&sha512)
                .expect("sha512 digest")
                .hex_suffix()
                .is_none()
        );
        assert!(
            ManifestDigest::new(&blake3)
                .expect("blake3 digest")
                .hex_suffix()
                .is_none()
        );
        assert!(ManifestDigest::new(sha512).is_ok());
        assert!(ManifestDigest::new(blake3).is_ok());
    }

    #[test]
    fn integrity_digests_reject_non_cryptographic_or_noncanonical_values() {
        let malformed = [
            "catalog-digest-synthetic-001".to_owned(),
            "a".repeat(64),
            format!("md5:{}", "a".repeat(32)),
            format!("SHA256:{}", "a".repeat(64)),
            format!("sha256:{}A", "a".repeat(63)),
            format!("sha256:{}g", "a".repeat(63)),
            format!("sha256:{}", "a".repeat(63)),
            format!("sha256:{}", "a".repeat(65)),
        ];

        for value in malformed {
            assert_eq!(
                ManifestDigest::new(&value).unwrap_err().to_string(),
                "ManifestDigest is not canonical",
                "accepted malformed digest {value}"
            );
        }
    }

    #[test]
    fn integrity_digest_deserialization_is_checked() {
        let value = serde_json::json!("catalog-digest-synthetic-001");
        assert_eq!(
            serde_json::from_value::<ManifestDigest>(value)
                .unwrap_err()
                .to_string(),
            "ManifestDigest is not canonical"
        );
    }
}
