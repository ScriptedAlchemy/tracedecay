//! Daily observability rollup tables kept for existing global databases.
//!
//! The Work execution producer that published rollups was removed, so nothing
//! writes or reads rollup generations. The schema stays so existing stores
//! open unchanged, and retention keeps the rows those stores already hold
//! bounded by the rollup horizon.

mod retention;
mod schema;
mod types;

pub(crate) use retention::expire_observability_rollups;
pub(crate) use schema::OBSERVABILITY_ROLLUP_SCHEMA_V1;
use types::{OBSERVABILITY_ROLLUP_RETENTION_DAYS_V1, SECONDS_PER_DAY};
pub use types::{ObservabilityRollupRetentionReceiptV1, merge_coverage};
