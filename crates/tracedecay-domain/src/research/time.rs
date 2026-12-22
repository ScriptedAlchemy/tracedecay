use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// UTC timestamp represented as microseconds from the Unix epoch.
#[derive(
    Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq, PartialOrd, Ord, Hash,
)]
#[serde(transparent)]
pub struct UtcMicros(pub i64);

impl UtcMicros {
    #[must_use]
    pub const fn from_unix_seconds(seconds: i64) -> Self {
        Self(seconds.saturating_mul(1_000_000))
    }
}
