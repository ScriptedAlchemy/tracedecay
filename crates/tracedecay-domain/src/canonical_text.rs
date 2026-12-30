//! Identity newtypes. Blood decides which texts they accept.

use thiserror::Error;

/// Why a text was refused.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum DomainError {
    #[error("{field} must not be empty")]
    Empty { field: &'static str },
    #[error("{field} is not canonical")]
    NonCanonical { field: &'static str },
}

#[repr(u32)]
enum TextRule {
    Id = 1,
    Digest,
    Path,
}

unsafe extern "C" {
    fn td_text_rule(rule: u32, text: *const u8, text_len: usize) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// A trapped rule accepts nothing.
fn judge(rule: TextRule, text: &str, field: &'static str) -> Result<(), DomainError> {
    // SAFETY: Blood reads the text only during the call.
    let (verdict, trap) = unsafe {
        let verdict = td_text_rule(rule as u32, text.as_ptr(), text.len());
        (verdict, blood_last_trap_code())
    };
    match (verdict, trap) {
        (1, 0) => Ok(()),
        (2, 0) => Err(DomainError::Empty { field }),
        _ => Err(DomainError::NonCanonical { field }),
    }
}

/// Trimmed text of at most 512 bytes without control characters.
pub(crate) fn validate_canonical_string(
    value: &str,
    field: &'static str,
) -> Result<(), DomainError> {
    judge(TextRule::Id, value, field)
}

/// [`validate_canonical_string`] for the families that report an empty value
/// as non-canonical.
pub(crate) fn validate_canonical_identity(
    value: &str,
    field: &'static str,
) -> Result<(), DomainError> {
    judge(TextRule::Id, value, field).map_err(|_| DomainError::NonCanonical { field })
}

/// `sha256:` or `blake3:` over 64 lowercase hex digits, `sha512:` over 128.
pub(crate) fn validate_integrity_digest(
    value: &str,
    field: &'static str,
) -> Result<(), DomainError> {
    judge(TextRule::Digest, value, field)
}

/// Validate the canonical repository-relative logical-path grammar shared by
/// snapshot files and production admission evidence.
pub fn validate_code_logical_path(logical_path: &str) -> Result<(), DomainError> {
    judge(TextRule::Path, logical_path, "snapshot logical path")
}

/// `tag` followed by the lowercase hex encoding of `bytes`. The tag must
/// include its separator, e.g. `"sha256:"`.
#[must_use]
pub(crate) fn encode_tagged_lowercase_hex(tag: &str, bytes: &[u8]) -> String {
    const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

    let mut encoded = String::with_capacity(tag.len() + bytes.len().saturating_mul(2));
    encoded.push_str(tag);
    for byte in bytes {
        encoded.push(char::from(HEX_DIGITS[usize::from(byte >> 4)]));
        encoded.push(char::from(HEX_DIGITS[usize::from(byte & 0x0f)]));
    }
    encoded
}

/// Declare string newtypes that hold only what `$validate` accepts. A refusal
/// names the type.
///
/// The expansion expects `Deserialize`, `Deserializer` and `fmt` in scope at
/// the invocation site.
macro_rules! text_newtype {
    ($validate:path; $($name:ident),+ $(,)?) => {$(
        #[doc = concat!("Strongly typed canonical text: `", stringify!($name), "`.")]
        #[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Result<Self, $crate::DomainError> {
                let value = value.into();
                $validate(&value, stringify!($name))?;
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }

            pub fn validate(&self) -> Result<(), $crate::DomainError> {
                $validate(&self.0, stringify!($name))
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
            type Error = $crate::DomainError;

            fn try_from(value: String) -> Result<Self, Self::Error> {
                Self::new(value)
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(&self.0)
            }
        }
    )+};
}

pub(crate) use text_newtype;
