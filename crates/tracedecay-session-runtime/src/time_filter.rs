//! Time filters shared by retained session, Git correlation and LCM queries.

use tracedecay_capture::{parse_rfc3339_timestamp, parse_yyyy_mm_dd_utc_start};
use tracedecay_contracts::RetainedSurfaceExecutionErrorV1;
use tracedecay_contracts::retained_surfaces::RetainedTimeFilterV1;
use tracedecay_runtime_core::tracedecay::current_timestamp;

pub(crate) enum TimeBound {
    Start,
    End,
}

impl TimeBound {
    /// Explicit microsecond values pass through unchanged. Text filters use
    /// Unix seconds, including inclusive UTC boundaries for whole days.
    pub(crate) fn resolve(
        self,
        value: Option<&RetainedTimeFilterV1>,
    ) -> Result<Option<i64>, RetainedSurfaceExecutionErrorV1> {
        let Some(value) = value else {
            return Ok(None);
        };
        let parsed = match value {
            RetainedTimeFilterV1::Micros(value) => i64::try_from(*value).ok(),
            RetainedTimeFilterV1::Expression(value) => self.parse(value, current_timestamp),
        };
        parsed
            .map(Some)
            .ok_or(RetainedSurfaceExecutionErrorV1::InvalidRequest)
    }

    fn parse(self, value: &str, now: impl FnOnce() -> i64) -> Option<i64> {
        let text = value.trim();
        if let Ok(timestamp) = text.parse::<i64>() {
            return (timestamp >= 0).then_some(timestamp);
        }
        if let Some(timestamp) = parse_rfc3339_timestamp(text) {
            return Some(timestamp);
        }
        let day_bound = |start| match self {
            Self::Start => start,
            Self::End => start + 86_399,
        };
        if let Some(start) = parse_yyyy_mm_dd_utc_start(text) {
            return Some(day_bound(start));
        }
        let now = now();
        let normalized = text.to_ascii_lowercase();
        match normalized.as_str() {
            "today" => return Some(day_bound(now.div_euclid(86_400) * 86_400)),
            "yesterday" => return Some(day_bound(now.div_euclid(86_400) * 86_400 - 86_400)),
            _ => {}
        }

        let mut words = normalized.split_whitespace();
        let (count, unit) = match (words.next()?, words.next()?, words.next()) {
            ("last", unit, None) => (1_i64, unit),
            ("last", count, Some(unit)) | (count, unit, Some("ago")) => {
                (count.parse::<i64>().ok()?, unit)
            }
            _ => return None,
        };
        if count <= 0 || words.next().is_some() {
            return None;
        }
        let seconds = match unit.trim_end_matches('s') {
            "minute" | "min" => 60,
            "hour" | "hr" => 3_600,
            "day" => 86_400,
            "week" => 604_800,
            _ => return None,
        };
        Some(now.saturating_sub(count.checked_mul(seconds)?))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        RetainedSurfaceExecutionErrorV1::InvalidRequest,
        RetainedTimeFilterV1::{Expression, Micros},
        TimeBound::{End, Start},
    };

    #[test]
    fn preserves_optional_bounds_and_rejects_invalid_values() {
        assert_eq!(Start.resolve(None), Ok(None));
        assert_eq!(End.resolve(Some(&Micros(1_234_567))), Ok(Some(1_234_567)));
        assert_eq!(Start.resolve(Some(&Micros(u64::MAX))), Err(InvalidRequest));
        assert_eq!(
            Start.resolve(Some(&Expression(" 123 ".into()))),
            Ok(Some(123))
        );
        for value in [
            "",
            " -1 ",
            "last zero hours",
            "last 0 days",
            "last 2 days ago",
            "9223372036854775807 weeks ago",
            "tomorrow",
        ] {
            assert_eq!(
                End.resolve(Some(&Expression(value.into()))),
                Err(InvalidRequest),
                "{value}"
            );
        }
    }

    #[test]
    fn parses_search_time_filters() {
        let now = 1_800_000_000_i64;
        let start = |value| Start.parse(value, || now);
        let end = |value| End.parse(value, || now);
        assert_eq!(start("1970-01-02T00:00:00Z"), Some(86_400));
        assert_eq!(start("1970-01-02"), Some(86_400));
        assert_eq!(end("1970-01-02"), Some(172_799));
        assert_eq!(start("last hour"), Some(now - 3_600));
        assert_eq!(start("last 2 days"), Some(now - 172_800));
        assert_eq!(start("15 minutes ago"), Some(now - 900));
        let today = now.div_euclid(86_400) * 86_400;
        assert_eq!(start("today"), Some(today));
        assert_eq!(end("today"), Some(today + 86_399));
        assert_eq!(end(" Yesterday "), Some(today - 1));
    }
}
