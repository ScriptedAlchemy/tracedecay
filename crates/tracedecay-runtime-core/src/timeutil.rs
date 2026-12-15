//! UTC display formatting and percentile calculations for runtime observations.

/// Returns the nearest-rank percentile from an ascending sample.
///
/// The caller owns sorting so repeated percentile reads can share one sort.
/// Empty samples and percentiles outside `1..=100` return `None`.
pub fn nearest_rank(sorted: &[u64], percentile: usize) -> Option<u64> {
    if sorted.is_empty() || !(1..=100).contains(&percentile) {
        return None;
    }
    let rank = percentile.saturating_mul(sorted.len()).div_ceil(100);
    sorted.get(rank.saturating_sub(1)).copied()
}

/// Formats "days since 1970-01-01 UTC" as `YYYY-MM-DD`.
pub fn format_yyyy_mm_dd(days: i64) -> String {
    format_calendar_day(days)
}

/// Formats Unix seconds as `YYYY-MM-DD HH:MM:SSZ`.
pub fn humanize_unix_secs(secs: i64) -> String {
    let (year, month, day) = civil_from_days(secs.div_euclid(86_400));
    let seconds_of_day = secs.rem_euclid(86_400);
    format!(
        "{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}Z",
        hour = seconds_of_day / 3_600,
        minute = (seconds_of_day / 60) % 60,
        second = seconds_of_day % 60,
    )
}

fn format_calendar_day(days: i64) -> String {
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Converts a Unix-day count to a proleptic Gregorian date.
fn civil_from_days(days: i64) -> (i128, u32, u32) {
    let z = i128::from(days) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = (z - era * 146_097) as u32;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = i128::from(year_of_era) + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    };
    let year = if month <= 2 { year + 1 } else { year };
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::{format_yyyy_mm_dd, humanize_unix_secs, nearest_rank};

    #[test]
    fn nearest_rank_uses_real_samples() {
        assert_eq!(nearest_rank(&[], 95), None);
        assert_eq!(nearest_rank(&[7], 95), Some(7));
        assert_eq!(nearest_rank(&[1, 2, 3, 4], 50), Some(2));
        assert_eq!(nearest_rank(&(1..=100).collect::<Vec<_>>(), 99), Some(99));
        assert_eq!(nearest_rank(&(1..=101).collect::<Vec<_>>(), 99), Some(100));
        assert_eq!(nearest_rank(&[1], 0), None);
        assert_eq!(nearest_rank(&[1], 101), None);
    }

    #[test]
    fn formats_far_future_days_with_prior_bytes() {
        assert_eq!(format_yyyy_mm_dd(100_000_000), "275760-09-13");
        assert_eq!(
            humanize_unix_secs(8_640_000_000_000),
            "275760-09-13 00:00:00Z"
        );
    }

    #[test]
    fn nearest_rank_uses_descriptive_sample_labels() {
        let samples = [10_u64, 20, 30, 40, 50];
        assert_eq!(nearest_rank(&samples, 50), Some(30));
        assert_eq!(nearest_rank(&samples, 95), Some(50));
        assert_eq!(nearest_rank(&samples, 99), Some(50));
    }
}
