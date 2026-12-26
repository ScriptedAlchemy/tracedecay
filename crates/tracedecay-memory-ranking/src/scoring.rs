//! Canonical project-memory scoring primitives.

use tracedecay_domain::UtcMicros;

/// Upper bound of a combined score, in millionths.
const MAX_PROJECT_MEMORY_SEARCH_SCORE_MILLIONTHS: u32 = 1_500_000;
const FTS_SCORE_WEIGHT: f64 = 0.40;
const JACCARD_SCORE_WEIGHT: f64 = 0.30;
const HOLOGRAPHIC_SCORE_WEIGHT: f64 = 0.30;
const RETRIEVAL_REINFORCEMENT_WEIGHT: f64 = 0.02;
const RETRIEVAL_REINFORCEMENT_CAP: f64 = 0.50;

pub fn project_memory_holographic_midpoint(similarity: f64) -> f64 {
    f64::midpoint(similarity, 1.0).clamp(0.0, 1.0)
}

pub fn project_memory_combined_score(
    fts: f64,
    jaccard: f64,
    holographic: f64,
    trust: f64,
    temporal_decay: f64,
    retrieval_count: u64,
) -> f64 {
    let relevance = fts.mul_add(
        FTS_SCORE_WEIGHT,
        jaccard.mul_add(JACCARD_SCORE_WEIGHT, holographic * HOLOGRAPHIC_SCORE_WEIGHT),
    );
    relevance
        * trust.clamp(0.0, 1.0)
        * temporal_decay.clamp(0.0, 1.0)
        * project_memory_reinforcement(retrieval_count)
}

pub fn project_memory_reinforcement(retrieval_count: u64) -> f64 {
    1.0 + (RETRIEVAL_REINFORCEMENT_WEIGHT * (retrieval_count as f64).ln_1p())
        .min(RETRIEVAL_REINFORCEMENT_CAP)
}

pub fn project_memory_score_millionths(value: f64) -> u32 {
    (value.clamp(
        0.0,
        f64::from(MAX_PROJECT_MEMORY_SEARCH_SCORE_MILLIONTHS) / 1_000_000.0,
    ) * 1_000_000.0)
        .round() as u32
}

pub fn project_memory_temporal_decay(updated_at: UtcMicros, now: UtcMicros) -> f64 {
    if updated_at.0 <= 0 {
        return 1.0;
    }
    decay_for_age(now.0.saturating_sub(updated_at.0) as f64)
}

/// Preserve fractional milliseconds and subtract before converting to microseconds.
pub fn project_memory_temporal_decay_ms(updated_at: f64, now: f64) -> f64 {
    if updated_at <= 0.0 {
        return 1.0;
    }
    decay_for_age((now - updated_at) * 1_000.0)
}

fn decay_for_age(age_micros: f64) -> f64 {
    let age_days = age_micros.max(0.0) / 86_400_000_000.0;
    0.5_f64.powf(age_days / 365.0).clamp(0.10, 1.0)
}

#[cfg(test)]
mod tests {
    use super::{
        project_memory_combined_score, project_memory_score_millionths,
        project_memory_temporal_decay, project_memory_temporal_decay_ms,
    };
    use tracedecay_domain::UtcMicros;

    #[test]
    fn fused_score_rounds_up_at_the_millionth_boundary() {
        let score = project_memory_combined_score(
            0.6225797407729144,
            0.21927807219278073,
            0.61728394011,
            1.0,
            1.0,
            0,
        );
        assert_eq!(score.to_bits(), 0.5000005000000001_f64.to_bits());
        assert_eq!(project_memory_score_millionths(score), 500_001);
    }

    #[test]
    fn millisecond_and_microsecond_clocks_agree() {
        let year = 365 * 86_400_000_000_i64;
        let now = 5 * year;
        for updated in [-1, 0, 1, now - year, now - 250, now + 1] {
            let micros = project_memory_temporal_decay(UtcMicros(updated), UtcMicros(now));
            let millis =
                project_memory_temporal_decay_ms(updated as f64 / 1000.0, now as f64 / 1000.0);
            assert_eq!(micros.to_bits(), millis.to_bits());
        }
    }
}
