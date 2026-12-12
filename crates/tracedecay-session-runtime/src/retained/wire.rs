//! One retained projection of domain coverage and hydration onto wire results.

use tracedecay_contracts::retained_surfaces::{
    ClosedUtcIntervalV1, SessionCoverageIntervalV1, SessionCoverageReasonV1,
    SessionCoverageRequestV1, SessionCoverageStateV1,
    SessionSourceCoverageV1 as WireSourceCoverageV1, TemporalCoverageV1, ValidCoverageIntervalV1,
};
use tracedecay_domain::{
    ClosedUtcIntervalV1 as DomainClosedUtcIntervalV1, SessionSourceCoverageIntervalV1,
    SessionSourceCoverageV1, TemporalCoverageCountsV1,
    ValidCoverageIntervalV1 as DomainValidCoverageIntervalV1,
};

pub(super) const fn coverage(value: TemporalCoverageCountsV1) -> TemporalCoverageV1 {
    TemporalCoverageV1 {
        visible: value.visible,
        hidden: value.hidden,
        unknown: value.unknown,
        redacted: value.redacted,
    }
}

pub(super) fn source_coverage(value: SessionSourceCoverageV1) -> WireSourceCoverageV1 {
    WireSourceCoverageV1 {
        source_id: value.source_id().as_str().to_owned(),
        observed_frontier: value.observed_frontier().value(),
        committed_frontier: value.committed_frontier().value(),
        target_watermark: value.target_watermark().value(),
        request: SessionCoverageRequestV1 {
            mode: value.request().mode(),
        },
        covered_intervals: value
            .covered_intervals()
            .iter()
            .cloned()
            .map(coverage_interval)
            .collect(),
        missing_intervals: value
            .missing_intervals()
            .iter()
            .cloned()
            .map(coverage_interval)
            .collect(),
        state: SessionCoverageStateV1::from(value.state()),
        reason: SessionCoverageReasonV1::from(value.reason()),
    }
}

fn coverage_interval(value: SessionSourceCoverageIntervalV1) -> SessionCoverageIntervalV1 {
    SessionCoverageIntervalV1 {
        knowledge: closed_interval(value.knowledge),
        valid: match value.valid {
            DomainValidCoverageIntervalV1::Known(interval) => {
                ValidCoverageIntervalV1::Known(closed_interval(interval))
            }
            DomainValidCoverageIntervalV1::Unknown => ValidCoverageIntervalV1::Unknown,
        },
    }
}

fn closed_interval(value: DomainClosedUtcIntervalV1) -> ClosedUtcIntervalV1 {
    ClosedUtcIntervalV1 {
        from_inclusive: value.from_inclusive().map(|value| value.0),
        through_inclusive: value.through_inclusive().map(|value| value.0),
    }
}
