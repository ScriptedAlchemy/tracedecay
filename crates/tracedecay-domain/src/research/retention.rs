use serde::{Deserialize, Deserializer, Serialize};

use super::error::DomainError;
use super::id::validate_canonical_string;

/// Registry-owned retention class code. The domain records the code without
/// implementing retention policy or storage behavior.
#[derive(Clone, Debug, Serialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(transparent)]
pub struct RetentionClass(String);

impl RetentionClass {
    pub fn new(value: impl Into<String>) -> Result<Self, DomainError> {
        let value = value.into();
        validate_canonical_string(&value, "RetentionClass")?;
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl<'de> Deserialize<'de> for RetentionClass {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        Self::new(String::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}
