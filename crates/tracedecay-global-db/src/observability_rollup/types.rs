use tracedecay_domain::CoverageStateV1;

pub(super) const OBSERVABILITY_ROLLUP_RETENTION_DAYS_V1: i64 = 395;
pub(super) const SECONDS_PER_DAY: i64 = 86_400;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ObservabilityRollupRetentionReceiptV1 {
    pub expired_generations: u64,
    pub expired_journal_entries: u64,
    pub expired_dirty_days: u64,
    pub advanced_frontiers: u64,
}

/// The less trustworthy of two coverage claims.
pub fn merge_coverage(left: CoverageStateV1, right: CoverageStateV1) -> CoverageStateV1 {
    const fn rank(state: CoverageStateV1) -> u8 {
        match state {
            CoverageStateV1::Known => 0,
            CoverageStateV1::Capped => 1,
            CoverageStateV1::Sampled => 2,
            CoverageStateV1::Partial => 3,
            CoverageStateV1::Stale => 4,
            CoverageStateV1::Unknown => 5,
        }
    }
    if rank(left) >= rank(right) {
        left
    } else {
        right
    }
}
