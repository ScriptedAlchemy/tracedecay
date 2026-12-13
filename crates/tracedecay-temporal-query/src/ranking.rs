use std::collections::BTreeMap;

use serde::Serialize;
use thiserror::Error;
use tracedecay_domain::{ByteRangeV1, RetrievalAnchorId, TemporalCandidateChannelV1};

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct RankingCandidate {
    pub stable_id: String,
    pub anchor_id: RetrievalAnchorId,
    pub retriever_record_id: String,
    pub channel: TemporalCandidateChannelV1,
    pub raw_score: i64,
    pub knowledge_at_micros: i64,
    pub logical_message: Option<String>,
    pub turn: Option<String>,
    pub session: Option<String>,
    pub source: Option<String>,
    pub evidence_role: Option<String>,
    pub exact_ranges: Vec<ByteRangeV1>,
    /// Exact persisted generation that admitted this candidate.
    ///
    /// Root-wide retrieval carries this through candidate planning so the
    /// later participant freeze and record read cannot silently switch to a
    /// newer generation.
    pub participant_generation: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DiversityLimits {
    pub per_logical_message: usize,
    pub per_turn: usize,
    pub per_session: usize,
    pub per_source: usize,
    pub per_evidence_role: usize,
}

impl DiversityLimits {
    pub const fn unbounded() -> Self {
        Self {
            per_logical_message: usize::MAX,
            per_turn: usize::MAX,
            per_session: usize::MAX,
            per_source: usize::MAX,
            per_evidence_role: usize::MAX,
        }
    }
}

impl Default for DiversityLimits {
    fn default() -> Self {
        Self {
            per_logical_message: 1,
            per_turn: 2,
            per_session: 8,
            per_source: 4,
            per_evidence_role: 8,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RankedCandidate {
    pub stable_id: String,
    pub anchor_id: RetrievalAnchorId,
    pub normalized_score_micros: u64,
    pub knowledge_at_micros: i64,
    pub logical_message: Option<String>,
    pub turn: Option<String>,
    pub session: Option<String>,
    pub source: Option<String>,
    pub evidence_role: Option<String>,
    pub contributions: Vec<RetrieverContribution>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetrieverContribution {
    pub channel: TemporalCandidateChannelV1,
    pub source: Option<String>,
    pub retriever_record_id: String,
    pub retriever_ordinal: u64,
    pub raw_score: i64,
    pub calibrated_score_micros: u64,
    pub exact_ranges: Vec<ByteRangeV1>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum RankTier {
    Approximate = 1,
    ExactPhrase = 2,
    ExactMessage = 3,
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum RankingError {
    #[error("duplicate stable_id `{stable_id}` has conflicting ranking metadata across partitions")]
    ConflictingDuplicateMetadata { stable_id: String },
}

pub type RankedResult = Result<Vec<RankedCandidate>, RankingError>;

const TIER_SPAN: u64 = 1_000_000;

/// Exclusive upper bound of [`RankedCandidate::normalized_score_micros`].
///
/// `encode_score` packs the rank tier into the high decade, so a ranked
/// temporal score is `tier * TIER_SPAN + within_tier` over tiers `1..=3`, and
/// only a corroborating occurrence exports zero. A consumer that calibrates
/// this score domain must span the whole range; a calibration capped at
/// `TIER_SPAN` saturates every ranked anchor to the same calibrated feature.
pub const NORMALIZED_SCORE_CEILING_MICROS: u64 = 4 * TIER_SPAN;

/// Partition key for raw-score normalization. Absent sources stay singleton
/// partitions without colliding with a concrete `source` string value.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum SourcePartitionKey<'a> {
    Absent { stable_id: &'a str },
    Present(&'a str),
}

impl<'a> SourcePartitionKey<'a> {
    fn new(stable_id: &'a str, source: Option<&'a str>) -> Self {
        match source {
            Some(source) => Self::Present(source),
            None => Self::Absent { stable_id },
        }
    }
}

#[tracing::instrument(name = "temporal.rank", level = "trace", skip_all)]
pub fn rank_candidates(candidates: &[RankingCandidate], limits: DiversityLimits) -> RankedResult {
    let mut by_channel_and_source: BTreeMap<
        (TemporalCandidateChannelV1, SourcePartitionKey<'_>),
        Vec<PreparedCandidate<'_>>,
    > = BTreeMap::new();
    for candidate in prepare_candidates(candidates)? {
        by_channel_and_source
            .entry((
                candidate.channel,
                SourcePartitionKey::new(candidate.stable_id, candidate.metadata.source()),
            ))
            .or_default()
            .push(candidate);
    }

    let mut best_by_id: BTreeMap<&str, ScoredFusion> = BTreeMap::new();
    for ((channel, _source), mut channel_candidates) in by_channel_and_source {
        channel_candidates.sort_by(|left, right| {
            right
                .raw_score
                .cmp(&left.raw_score)
                .then_with(|| {
                    right
                        .metadata
                        .knowledge_at_micros()
                        .cmp(&left.metadata.knowledge_at_micros())
                })
                .then_with(|| left.stable_id.cmp(right.stable_id))
        });
        let count = channel_candidates.len() as u64;
        let tier = rank_tier(channel);
        for (index, candidate) in channel_candidates.into_iter().enumerate() {
            let ordinal = count.saturating_sub(index as u64);
            let within_channel =
                (u128::from(ordinal) * u128::from(TIER_SPAN - 1) / u128::from(count)) as u64;
            let contribution = encode_score(tier, within_channel);
            let provenance = RetrieverContribution {
                channel,
                source: candidate.metadata.source().map(str::to_owned),
                retriever_record_id: candidate.retriever_record_id.to_owned(),
                retriever_ordinal: u64::try_from(index).unwrap_or(u64::MAX),
                raw_score: candidate.raw_score,
                calibrated_score_micros: contribution,
                exact_ranges: candidate.exact_ranges,
            };
            match best_by_id.get_mut(candidate.stable_id) {
                Some(existing) => {
                    merge_contribution(existing, tier, contribution, provenance);
                }
                None => {
                    best_by_id.insert(
                        candidate.stable_id,
                        ScoredFusion {
                            tier,
                            within_tier_score: contribution,
                            ranked: candidate.metadata.into_ranked(contribution, provenance),
                        },
                    );
                }
            }
        }
    }

    let mut ranked = best_by_id
        .into_values()
        .map(|fusion| {
            let mut ranked = fusion.ranked;
            ranked.normalized_score_micros = fusion.within_tier_score;
            ranked.contributions.sort_by(|left, right| {
                rank_tier(right.channel)
                    .cmp(&rank_tier(left.channel))
                    .then_with(|| left.channel.cmp(&right.channel))
                    .then_with(|| left.source.cmp(&right.source))
                    .then_with(|| left.retriever_ordinal.cmp(&right.retriever_ordinal))
            });
            ranked
        })
        .collect::<Vec<_>>();
    ranked.sort_by(|left, right| {
        right
            .normalized_score_micros
            .cmp(&left.normalized_score_micros)
            .then_with(|| right.knowledge_at_micros.cmp(&left.knowledge_at_micros))
            .then_with(|| left.stable_id.cmp(&right.stable_id))
    });
    Ok(apply_diversity(ranked, limits))
}

/// Metadata shared by every candidate row of one `stable_id`: identity fields
/// come from the first row seen, optional fields from the first row that
/// supplied them. Borrows the input slice; owned strings are produced once,
/// when the ranked output is built.
#[derive(Clone, Copy)]
struct MergedMetadata<'a> {
    first: &'a RankingCandidate,
    logical_message: Option<&'a str>,
    turn: Option<&'a str>,
    session: Option<&'a str>,
    evidence_role: Option<&'a str>,
}

impl<'a> MergedMetadata<'a> {
    fn source(&self) -> Option<&'a str> {
        self.first.source.as_deref()
    }

    fn knowledge_at_micros(&self) -> i64 {
        self.first.knowledge_at_micros
    }

    fn into_ranked(self, score: u64, provenance: RetrieverContribution) -> RankedCandidate {
        RankedCandidate {
            stable_id: self.first.stable_id.clone(),
            anchor_id: self.first.anchor_id.clone(),
            normalized_score_micros: score,
            knowledge_at_micros: self.first.knowledge_at_micros,
            logical_message: self.logical_message.map(str::to_owned),
            turn: self.turn.map(str::to_owned),
            session: self.session.map(str::to_owned),
            source: self.first.source.clone(),
            evidence_role: self.evidence_role.map(str::to_owned),
            contributions: vec![provenance],
        }
    }
}

/// One collapsed `(stable_id, channel, retriever_record_id)` evidence row:
/// the winning raw score, the merged exact ranges (the only owned scratch),
/// and the stable_id's merged metadata.
struct PreparedCandidate<'a> {
    stable_id: &'a str,
    channel: TemporalCandidateChannelV1,
    retriever_record_id: &'a str,
    raw_score: i64,
    exact_ranges: Vec<ByteRangeV1>,
    metadata: MergedMetadata<'a>,
}

fn prepare_candidates(
    candidates: &[RankingCandidate],
) -> Result<Vec<PreparedCandidate<'_>>, RankingError> {
    let mut metadata_by_id = BTreeMap::<&str, MergedMetadata<'_>>::new();
    for candidate in candidates {
        match metadata_by_id.get_mut(candidate.stable_id.as_str()) {
            Some(existing) => {
                if merged_metadata_conflicts(existing, candidate) {
                    return Err(RankingError::ConflictingDuplicateMetadata {
                        stable_id: candidate.stable_id.clone(),
                    });
                }
                fill_absent(&mut existing.logical_message, &candidate.logical_message);
                fill_absent(&mut existing.turn, &candidate.turn);
                fill_absent(&mut existing.session, &candidate.session);
                fill_absent(&mut existing.evidence_role, &candidate.evidence_role);
            }
            None => {
                metadata_by_id.insert(
                    candidate.stable_id.as_str(),
                    MergedMetadata {
                        first: candidate,
                        logical_message: candidate.logical_message.as_deref(),
                        turn: candidate.turn.as_deref(),
                        session: candidate.session.as_deref(),
                        evidence_role: candidate.evidence_role.as_deref(),
                    },
                );
            }
        }
    }

    // An idempotent max-evidence collapse prevents duplicate row count from
    // changing any channel partition's ordinal denominator.
    struct UniqueEntry {
        best_index: usize,
        exact_ranges: Vec<ByteRangeV1>,
    }
    let mut unique_by_id_channel_and_record =
        BTreeMap::<(&str, TemporalCandidateChannelV1, &str), UniqueEntry>::new();
    for (index, candidate) in candidates.iter().enumerate() {
        let key = (
            candidate.stable_id.as_str(),
            candidate.channel,
            candidate.retriever_record_id.as_str(),
        );
        match unique_by_id_channel_and_record.get_mut(&key) {
            Some(existing) => {
                if candidates[existing.best_index].source != candidate.source {
                    return Err(RankingError::ConflictingDuplicateMetadata {
                        stable_id: candidate.stable_id.clone(),
                    });
                }
                existing
                    .exact_ranges
                    .extend(candidate.exact_ranges.iter().copied());
                if candidate.raw_score > candidates[existing.best_index].raw_score {
                    existing.best_index = index;
                }
            }
            None => {
                unique_by_id_channel_and_record.insert(
                    key,
                    UniqueEntry {
                        best_index: index,
                        exact_ranges: candidate.exact_ranges.clone(),
                    },
                );
            }
        }
    }

    let mut prepared = Vec::with_capacity(unique_by_id_channel_and_record.len());
    for ((stable_id, channel, retriever_record_id), entry) in unique_by_id_channel_and_record {
        let mut exact_ranges = entry.exact_ranges;
        exact_ranges.sort_by_key(|range| (range.start(), range.end()));
        exact_ranges.dedup();
        let Some(metadata) = metadata_by_id.get(stable_id).copied() else {
            return Err(RankingError::ConflictingDuplicateMetadata {
                stable_id: stable_id.to_owned(),
            });
        };
        prepared.push(PreparedCandidate {
            stable_id,
            channel,
            retriever_record_id,
            raw_score: candidates[entry.best_index].raw_score,
            exact_ranges,
            metadata,
        });
    }
    Ok(prepared)
}

fn fill_absent<'a>(slot: &mut Option<&'a str>, value: &'a Option<String>) {
    if slot.is_none() {
        *slot = value.as_deref();
    }
}

fn merged_metadata_conflicts(existing: &MergedMetadata<'_>, candidate: &RankingCandidate) -> bool {
    existing.first.anchor_id != candidate.anchor_id
        || existing.first.knowledge_at_micros != candidate.knowledge_at_micros
        // Source domains are never partially filled: Absent vs Present would
        // reclassify raw scores into another calibration partition.
        || existing.first.source != candidate.source
        || option_conflicts(
            existing.logical_message,
            candidate.logical_message.as_deref(),
        )
        || option_conflicts(existing.turn, candidate.turn.as_deref())
        || option_conflicts(existing.session, candidate.session.as_deref())
        || option_conflicts(
            existing.evidence_role,
            candidate.evidence_role.as_deref(),
        )
}

struct ScoredFusion {
    tier: RankTier,
    within_tier_score: u64,
    ranked: RankedCandidate,
}

fn merge_contribution(
    existing: &mut ScoredFusion,
    tier: RankTier,
    contribution: u64,
    provenance: RetrieverContribution,
) {
    existing.ranked.contributions.push(provenance);
    if tier > existing.tier {
        existing.tier = tier;
        existing.within_tier_score = contribution;
    } else if tier == existing.tier {
        existing.within_tier_score = existing.within_tier_score.max(contribution);
    }
}

fn option_conflicts(left: Option<&str>, right: Option<&str>) -> bool {
    matches!((left, right), (Some(left), Some(right)) if left != right)
}

const fn rank_tier(channel: TemporalCandidateChannelV1) -> RankTier {
    match channel {
        TemporalCandidateChannelV1::Anchor | TemporalCandidateChannelV1::ExactMessage => {
            RankTier::ExactMessage
        }
        TemporalCandidateChannelV1::Phrase
        | TemporalCandidateChannelV1::Span
        | TemporalCandidateChannelV1::Burst => RankTier::ExactPhrase,
        TemporalCandidateChannelV1::Scope
        | TemporalCandidateChannelV1::Entity
        | TemporalCandidateChannelV1::Time
        | TemporalCandidateChannelV1::Lexical
        | TemporalCandidateChannelV1::LexicalRelaxed
        | TemporalCandidateChannelV1::Summary => RankTier::Approximate,
    }
}

fn encode_score(tier: RankTier, within_tier: u64) -> u64 {
    (tier as u64)
        .saturating_mul(TIER_SPAN)
        .saturating_add(within_tier.min(TIER_SPAN - 1))
}

fn apply_diversity(ranked: Vec<RankedCandidate>, limits: DiversityLimits) -> Vec<RankedCandidate> {
    let mut counts = [(); 5].map(|_| BTreeMap::new());
    ranked
        .into_iter()
        .filter(|candidate| {
            let keys = [
                candidate.logical_message.as_deref(),
                candidate.turn.as_deref(),
                candidate.session.as_deref(),
                candidate.source.as_deref(),
                candidate.evidence_role.as_deref(),
            ];
            let caps = [
                limits.per_logical_message,
                limits.per_turn,
                limits.per_session,
                limits.per_source,
                limits.per_evidence_role,
            ];
            if keys
                .iter()
                .zip(caps)
                .enumerate()
                .any(|(index, (key, cap))| at_limit(&counts[index], *key, cap))
            {
                return false;
            }
            for (index, key) in keys.into_iter().enumerate() {
                increment(&mut counts[index], key);
            }
            true
        })
        .collect()
}

fn at_limit(counts: &BTreeMap<String, usize>, key: Option<&str>, limit: usize) -> bool {
    let Some(key) = key else {
        return false;
    };
    counts.get(key).copied().unwrap_or_default() >= limit
}

fn increment(counts: &mut BTreeMap<String, usize>, key: Option<&str>) {
    if let Some(key) = key {
        let count = counts.entry(key.to_string()).or_default();
        *count = count.saturating_add(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(
        stable_id: &str,
        channel: TemporalCandidateChannelV1,
        raw_score: i64,
        logical_message: Option<&str>,
    ) -> RankingCandidate {
        let anchor_id: RetrievalAnchorId =
            serde_json::from_str(&format!("\"{stable_id}\"")).expect("valid anchor");
        RankingCandidate {
            stable_id: stable_id.to_string(),
            anchor_id,
            retriever_record_id: stable_id.to_string(),
            channel,
            raw_score,
            knowledge_at_micros: 1,
            logical_message: logical_message.map(str::to_string),
            turn: None,
            session: Some("session-1".to_string()),
            source: Some("store-a".to_string()),
            evidence_role: Some("message".to_string()),
            exact_ranges: Vec::new(),
            participant_generation: 1,
        }
    }

    fn ids(ranked: &[RankedCandidate]) -> Vec<&str> {
        ranked.iter().map(|item| item.stable_id.as_str()).collect()
    }

    fn rank(candidates: &[RankingCandidate], limits: DiversityLimits) -> Vec<RankedCandidate> {
        rank_candidates(candidates, limits).expect("ranking succeeds")
    }

    #[test]
    fn ranking_normalizes_within_channels_not_across_raw_store_scales() {
        let first = vec![
            candidate("lex-a", TemporalCandidateChannelV1::Lexical, 20, None),
            candidate("lex-b", TemporalCandidateChannelV1::Lexical, 10, None),
            candidate("sum-a", TemporalCandidateChannelV1::Summary, 2_000, None),
            candidate("sum-b", TemporalCandidateChannelV1::Summary, 1_000, None),
        ];
        let scaled = vec![
            candidate(
                "lex-a",
                TemporalCandidateChannelV1::Lexical,
                2_000_000,
                None,
            ),
            candidate(
                "lex-b",
                TemporalCandidateChannelV1::Lexical,
                1_000_000,
                None,
            ),
            candidate("sum-a", TemporalCandidateChannelV1::Summary, 2, None),
            candidate("sum-b", TemporalCandidateChannelV1::Summary, 1, None),
        ];

        let first_ids = rank(&first, DiversityLimits::unbounded())
            .into_iter()
            .map(|item| item.stable_id)
            .collect::<Vec<_>>();
        let scaled_ids = rank(&scaled, DiversityLimits::unbounded())
            .into_iter()
            .map(|item| item.stable_id)
            .collect::<Vec<_>>();

        assert_eq!(first_ids, scaled_ids);
    }

    #[test]
    fn ranking_never_compares_raw_scores_from_different_sources() {
        let mut source_a = candidate("a", TemporalCandidateChannelV1::Lexical, 1, None);
        source_a.source = Some("source-a".to_string());
        let mut source_b = candidate("b", TemporalCandidateChannelV1::Lexical, 10_000, None);
        source_b.source = Some("source-b".to_string());
        let first = rank(
            &[source_a.clone(), source_b.clone()],
            DiversityLimits::unbounded(),
        );

        source_a.raw_score = 1_000_000;
        source_b.raw_score = 1;
        let rescaled = rank(&[source_a, source_b], DiversityLimits::unbounded());

        assert_eq!(ids(&first), ids(&rescaled));
    }

    #[test]
    fn ranking_does_not_sum_uncalibrated_channel_weights_across_channels() {
        let fused_same_id = rank(
            &[
                candidate("same", TemporalCandidateChannelV1::Lexical, 100, None),
                candidate("same", TemporalCandidateChannelV1::Summary, 100, None),
                candidate("same", TemporalCandidateChannelV1::Entity, 100, None),
            ],
            DiversityLimits::unbounded(),
        );
        let single_best = rank(
            &[candidate(
                "same",
                TemporalCandidateChannelV1::Entity,
                100,
                None,
            )],
            DiversityLimits::unbounded(),
        );

        assert_eq!(fused_same_id.len(), 1);
        assert_eq!(
            fused_same_id[0].normalized_score_micros, single_best[0].normalized_score_micros,
            "multi-channel hits must not accumulate uncalibrated weight sums"
        );
    }

    #[test]
    fn duplicate_stable_id_with_conflicting_metadata_returns_typed_error() {
        let mut left = candidate(
            "dup",
            TemporalCandidateChannelV1::Lexical,
            10,
            Some("msg-a"),
        );
        left.turn = Some("turn-a".to_string());
        let mut right = candidate(
            "dup",
            TemporalCandidateChannelV1::Summary,
            10,
            Some("msg-b"),
        );
        right.turn = Some("turn-b".to_string());

        let err = rank_candidates(&[left, right], DiversityLimits::unbounded())
            .expect_err("conflicting metadata must not silently merge");
        assert_eq!(
            err,
            RankingError::ConflictingDuplicateMetadata {
                stable_id: "dup".to_string(),
            }
        );
    }

    #[test]
    fn duplicate_multiplicity_does_not_change_unrelated_scores_or_final_order() {
        let unique = vec![
            candidate("a", TemporalCandidateChannelV1::Lexical, 100, Some("a")),
            candidate("b", TemporalCandidateChannelV1::Lexical, 90, Some("b")),
            candidate("c", TemporalCandidateChannelV1::Lexical, 80, Some("c")),
        ];
        let baseline = rank(&unique, DiversityLimits::unbounded());

        let mut duplicated = unique.clone();
        duplicated.extend(std::iter::repeat_n(unique[1].clone(), 4));
        let with_duplicates = rank(&duplicated, DiversityLimits::unbounded());

        assert_eq!(ids(&with_duplicates), ids(&baseline));
        for stable_id in ["a", "c"] {
            let baseline_score = baseline
                .iter()
                .find(|candidate| candidate.stable_id == stable_id)
                .expect("baseline candidate")
                .normalized_score_micros;
            let duplicate_score = with_duplicates
                .iter()
                .find(|candidate| candidate.stable_id == stable_id)
                .expect("candidate after duplicate collapse")
                .normalized_score_micros;
            assert_eq!(
                duplicate_score, baseline_score,
                "duplicate multiplicity changed unrelated candidate {stable_id}"
            );
        }
    }

    #[test]
    fn same_stable_id_fuses_valid_evidence_across_distinct_channels() {
        let mut lexical = candidate(
            "same",
            TemporalCandidateChannelV1::Lexical,
            100,
            Some("msg"),
        );
        lexical.evidence_role = Some("producer".to_string());
        let mut phrase = lexical.clone();
        phrase.channel = TemporalCandidateChannelV1::Phrase;
        phrase.raw_score = 1;

        let ranked = rank(&[lexical, phrase], DiversityLimits::unbounded());

        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].stable_id, "same");
        assert_eq!(ranked[0].evidence_role.as_deref(), Some("producer"));
        assert_eq!(
            ranked[0]
                .contributions
                .iter()
                .map(|contribution| contribution.channel)
                .collect::<Vec<_>>(),
            [
                TemporalCandidateChannelV1::Phrase,
                TemporalCandidateChannelV1::Lexical
            ]
        );
        assert_eq!(
            ranked[0]
                .contributions
                .iter()
                .map(|contribution| contribution.raw_score)
                .collect::<Vec<_>>(),
            [1, 100]
        );
        assert!(
            ranked[0].normalized_score_micros >= encode_score(RankTier::ExactPhrase, 0),
            "the strongest distinct channel must survive fusion"
        );
    }

    #[test]
    fn exact_message_preserves_producer_evidence_metadata() {
        let mut exact = candidate(
            "exact-producer",
            TemporalCandidateChannelV1::ExactMessage,
            i64::MIN,
            Some("exact message"),
        );
        exact.evidence_role = Some("producer".to_string());
        exact.source = Some("cursor".to_string());
        exact.exact_ranges = vec![ByteRangeV1::new(7, 19).expect("exact byte range")];
        let approximate = candidate(
            "approximate-neighbor",
            TemporalCandidateChannelV1::Lexical,
            i64::MAX,
            None,
        );

        let ranked = rank(&[approximate, exact], DiversityLimits::unbounded());

        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].stable_id, "exact-producer");
        assert_eq!(ranked[0].logical_message.as_deref(), Some("exact message"));
        assert_eq!(ranked[0].evidence_role.as_deref(), Some("producer"));
        assert_eq!(ranked[0].source.as_deref(), Some("cursor"));
        assert_eq!(
            ranked[0].contributions[0].exact_ranges,
            [ByteRangeV1::new(7, 19).expect("exact byte range")]
        );
        assert!(ranked[0].normalized_score_micros >= encode_score(RankTier::ExactMessage, 0));
    }

    #[test]
    fn repeated_exact_occurrence_ranges_fuse_deterministically() {
        let mut first = candidate("same", TemporalCandidateChannelV1::ExactMessage, 1, None);
        first.retriever_record_id = "occurrence-1".to_string();
        first.exact_ranges = vec![
            ByteRangeV1::new(8, 12).expect("second range"),
            ByteRangeV1::new(1, 5).expect("first range"),
        ];
        let mut duplicate = first.clone();
        duplicate.exact_ranges = vec![ByteRangeV1::new(1, 5).expect("duplicate range")];

        let forward = rank(
            &[first.clone(), duplicate.clone()],
            DiversityLimits::unbounded(),
        );
        let reversed = rank(&[duplicate, first], DiversityLimits::unbounded());

        assert_eq!(forward, reversed);
        assert_eq!(
            forward[0].contributions[0].exact_ranges,
            [
                ByteRangeV1::new(1, 5).expect("first range"),
                ByteRangeV1::new(8, 12).expect("second range"),
            ]
        );
    }

    #[test]
    fn conflicting_duplicate_metadata_is_order_independent() {
        let mut left = candidate("dup", TemporalCandidateChannelV1::Lexical, 10, Some("zzz"));
        left.source = Some("source-z".to_string());
        let mut right = candidate("dup", TemporalCandidateChannelV1::Lexical, 9, Some("aaa"));
        right.source = Some("source-a".to_string());

        let forward = rank_candidates(&[left.clone(), right.clone()], DiversityLimits::unbounded())
            .expect_err("conflicting metadata must be rejected");
        let reverse = rank_candidates(&[right, left], DiversityLimits::unbounded())
            .expect_err("conflicting metadata must be rejected");
        assert_eq!(forward, reverse);
        assert_eq!(
            forward,
            RankingError::ConflictingDuplicateMetadata {
                stable_id: "dup".to_string(),
            }
        );
    }

    #[test]
    fn exact_tiers_are_disjoint_and_scores_are_finitely_bounded() {
        let ranked = rank(
            &[
                candidate(
                    "approx",
                    TemporalCandidateChannelV1::Lexical,
                    i64::MAX,
                    None,
                ),
                candidate("phrase", TemporalCandidateChannelV1::Phrase, i64::MIN, None),
                candidate(
                    "message",
                    TemporalCandidateChannelV1::ExactMessage,
                    i64::MIN,
                    None,
                ),
            ],
            DiversityLimits::unbounded(),
        );

        let score = |stable_id| {
            ranked
                .iter()
                .find(|candidate| candidate.stable_id == stable_id)
                .expect("ranked candidate")
                .normalized_score_micros
        };
        assert!((TIER_SPAN..(2 * TIER_SPAN)).contains(&score("approx")));
        assert!(((2 * TIER_SPAN)..(3 * TIER_SPAN)).contains(&score("phrase")));
        assert!(((3 * TIER_SPAN)..(4 * TIER_SPAN)).contains(&score("message")));
        assert!(ranked.iter().all(|candidate| {
            candidate.normalized_score_micros < NORMALIZED_SCORE_CEILING_MICROS
        }));
    }

    #[test]
    fn absent_source_partitions_do_not_collide_with_nul_prefixed_source_strings() {
        let mut absent = candidate("b", TemporalCandidateChannelV1::Lexical, 1, Some("b"));
        absent.source = None;
        let mut colliding = candidate("a", TemporalCandidateChannelV1::Lexical, 100, Some("a"));
        colliding.source = Some("\0b".to_string());

        let ranked = rank(&[absent, colliding], DiversityLimits::unbounded());
        assert_eq!(ids(&ranked), vec!["a", "b"]);
        assert_eq!(
            ranked[0].normalized_score_micros, ranked[1].normalized_score_micros,
            "singleton absent/present partitions must not share a raw-score denominator"
        );
    }

    #[test]
    fn absent_and_present_sources_for_same_stable_id_conflict() {
        let mut absent = candidate("dup", TemporalCandidateChannelV1::Lexical, 10, Some("msg"));
        absent.source = None;
        let mut present = absent.clone();
        present.channel = TemporalCandidateChannelV1::Phrase;
        present.source = Some("store-a".to_string());

        let err = rank_candidates(&[absent, present], DiversityLimits::unbounded())
            .expect_err("Absent vs Present source must not fuse");
        assert_eq!(
            err,
            RankingError::ConflictingDuplicateMetadata {
                stable_id: "dup".to_string(),
            }
        );
    }

    #[test]
    fn conflicting_knowledge_timestamps_are_rejected_as_metadata_conflicts() {
        let mut left = candidate("dup", TemporalCandidateChannelV1::Lexical, 10, Some("msg"));
        left.knowledge_at_micros = 10;
        let mut right = candidate("dup", TemporalCandidateChannelV1::Summary, 10, Some("msg"));
        right.knowledge_at_micros = 20;

        let err = rank_candidates(&[left, right], DiversityLimits::unbounded())
            .expect_err("knowledge_at is ranking metadata and must not silently max-merge");
        assert_eq!(
            err,
            RankingError::ConflictingDuplicateMetadata {
                stable_id: "dup".to_string(),
            }
        );
    }

    #[test]
    fn ranking_ties_use_newest_knowledge_then_stable_id() {
        let mut newer_b = candidate("b", TemporalCandidateChannelV1::Lexical, 10, Some("b"));
        newer_b.knowledge_at_micros = 20;
        let mut older_a = candidate("a", TemporalCandidateChannelV1::Lexical, 10, Some("a"));
        older_a.knowledge_at_micros = 10;
        let mut newer_c = candidate("c", TemporalCandidateChannelV1::Lexical, 10, Some("c"));
        newer_c.knowledge_at_micros = 20;
        let ranked = rank(
            &[newer_b.clone(), older_a.clone(), newer_c.clone()],
            DiversityLimits::unbounded(),
        );
        assert_eq!(ids(&ranked), vec!["b", "c", "a"]);

        // Force equal normalized scores via singleton partitions.
        newer_b.source = Some("src-b".to_string());
        older_a.source = Some("src-a".to_string());
        newer_c.source = Some("src-c".to_string());

        let ranked = rank(&[newer_b, older_a, newer_c], DiversityLimits::unbounded());
        assert_eq!(ids(&ranked), vec!["b", "c", "a"]);
    }

    #[test]
    fn diversity_limits_enforce_every_dimension_independently() {
        let mk = |stable_id: &str,
                  logical: &str,
                  turn: &str,
                  session: &str,
                  source: &str,
                  role: &str| {
            let mut hit = candidate(
                stable_id,
                TemporalCandidateChannelV1::Lexical,
                10,
                Some(logical),
            );
            hit.turn = Some(turn.to_string());
            hit.session = Some(session.to_string());
            hit.source = Some(source.to_string());
            hit.evidence_role = Some(role.to_string());
            hit
        };
        let cases = [
            (
                "logical_message",
                DiversityLimits {
                    per_logical_message: 1,
                    ..DiversityLimits::unbounded()
                },
                mk("a", "shared", "t1", "s1", "src1", "r1"),
                mk("b", "shared", "t2", "s2", "src2", "r2"),
            ),
            (
                "turn",
                DiversityLimits {
                    per_turn: 1,
                    ..DiversityLimits::unbounded()
                },
                mk("a", "m1", "shared", "s1", "src1", "r1"),
                mk("b", "m2", "shared", "s2", "src2", "r2"),
            ),
            (
                "session",
                DiversityLimits {
                    per_session: 1,
                    ..DiversityLimits::unbounded()
                },
                mk("a", "m1", "t1", "shared", "src1", "r1"),
                mk("b", "m2", "t2", "shared", "src2", "r2"),
            ),
            (
                "source",
                DiversityLimits {
                    per_source: 1,
                    ..DiversityLimits::unbounded()
                },
                mk("a", "m1", "t1", "s1", "shared", "r1"),
                mk("b", "m2", "t2", "s2", "shared", "r2"),
            ),
            (
                "evidence_role",
                DiversityLimits {
                    per_evidence_role: 1,
                    ..DiversityLimits::unbounded()
                },
                mk("a", "m1", "t1", "s1", "src1", "shared"),
                mk("b", "m2", "t2", "s2", "src2", "shared"),
            ),
        ];
        for (dimension, limits, first, second) in cases {
            let ranked = rank(&[first, second], limits);
            assert_eq!(
                ids(&ranked),
                vec!["a"],
                "{dimension} diversity limit must drop the later duplicate"
            );
        }
    }

    #[test]
    fn fused_ranking_is_permutation_invariant_with_partial_metadata() {
        let mut lexical = candidate("same", TemporalCandidateChannelV1::Lexical, 50, None);
        lexical.turn = Some("turn-1".to_string());
        lexical.logical_message = None;
        let mut phrase = candidate("same", TemporalCandidateChannelV1::Phrase, 1, Some("msg-1"));
        phrase.turn = None;
        let other = candidate(
            "other",
            TemporalCandidateChannelV1::Summary,
            10,
            Some("other"),
        );

        let mut forward = vec![lexical.clone(), phrase.clone(), other.clone()];
        let baseline = rank(&forward, DiversityLimits::unbounded());
        forward.reverse();
        let reversed = rank(&forward, DiversityLimits::unbounded());
        assert_eq!(baseline, reversed);
        assert_eq!(ids(&baseline), vec!["same", "other"]);
        assert_eq!(baseline[0].logical_message.as_deref(), Some("msg-1"));
        assert_eq!(baseline[0].turn.as_deref(), Some("turn-1"));
        assert!(baseline[0].normalized_score_micros >= encode_score(RankTier::ExactPhrase, 0));
    }
}
