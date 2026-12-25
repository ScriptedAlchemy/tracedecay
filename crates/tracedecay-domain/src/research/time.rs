use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// UTC timestamp represented as microseconds from the Unix epoch.
#[derive(
    Clone, Copy, Debug, Serialize, Deserialize, JsonSchema, PartialEq, Eq, PartialOrd, Ord, Hash,
)]
#[serde(transparent)]
pub struct UtcMicros(pub i64);
