use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use tracedecay_domain::ObservationScopeV1;
use tracedecay_runtime_core::erase_send;

use crate::admission::HostAdmission;
use crate::observation::ObservationCancellation;
use crate::runtime::shared::TranscriptIngestStats;
use crate::runtime::source::{
    HostProviderCoverage, persist_host_provider_coverage, read_host_provider_coverage,
};
use crate::runtime::store_port::TranscriptIngestStore;
use crate::runtime::{
    SessionProvider, hosts::claude_observation, hosts::cline_like, hosts::hermes, hosts::kimi,
    hosts::kiro, hosts::opencode, hosts::pi, hosts::vibe,
};

use super::failure::{
    ProviderRunOutcome, cancelled_claude_provider_outcome, cancelled_provider_outcome,
    classify_transcript_ingest_failure, claude_catch_up_failure, failed_observation_run,
    warn_transcript_catch_up_failure,
};
use super::project_provider::hermes_run_outcome;
use super::provider::{CoveredCapture, ProviderRunResult};
use super::quarantine::SourceSweep;
use super::scheduler::{read_codex_discovery_frontier, write_codex_discovery_frontier};
use super::user::{
    BoundedProviderFailure, BoundedProviderOutcome, try_ingest_user_codex_sessions_rotated,
    try_ingest_user_cursor_sessions_with_db_bounded,
};

fn cursor_provider_run_outcome(
    result: Result<BoundedProviderOutcome, BoundedProviderFailure>,
) -> ProviderRunOutcome {
    match result {
        Ok(outcome) => ProviderRunOutcome::bounded(
            outcome.stats,
            outcome.bytes_consumed,
            outcome.deferred_by_byte_cap,
        ),
        Err(failure) => {
            let mut outcome = ProviderRunOutcome::bounded(
                failure.outcome.stats,
                failure.outcome.bytes_consumed,
                failure.outcome.deferred_by_byte_cap,
            );
            if !failure.error.is_cancelled() {
                outcome.add_failure(warn_transcript_catch_up_failure(
                    "cursor",
                    "observation",
                    &failure.error,
                    "Cursor transcript catch-up failed",
                ));
            }
            outcome
        }
    }
}

fn claude_provider_run_outcome(
    stats: &claude_observation::ClaudeObservationIngestStats,
    error: Option<&claude_observation::ClaudeObservationIngestError>,
    max_new_bytes: u64,
) -> ProviderRunOutcome {
    let mut outcome = ProviderRunOutcome::bounded(
        stats.transcript,
        stats.source_bytes_scanned,
        stats.deferred_sources > 0 || stats.source_bytes_scanned > max_new_bytes,
    );
    outcome.coverage_advanced = stats.advanced_coverage();
    if let Some(error) = error.filter(|error| !error.is_typed_cancellation()) {
        let failure = claude_catch_up_failure("observation", error);
        tracing::warn!(
            reason_code = failure.reason_code,
            retryable = failure.retryable,
            "Claude observation catch-up failed"
        );
        outcome.add_failure(failure);
    }
    outcome
}

fn codex_profile_coverage_update(
    discovery_waiting: bool,
    deferred_by_byte_cap: bool,
    frontier_persisted: bool,
) -> Option<HostProviderCoverage> {
    if discovery_waiting {
        // A concurrent scan produced no evidence about this profile. Do not
        // replace its last durable complete/partial coverage claim.
        return None;
    }
    Some(if deferred_by_byte_cap || !frontier_persisted {
        HostProviderCoverage::Partial
    } else {
        HostProviderCoverage::Complete
    })
}

pub(super) struct UserProviderUnit<'a, S> {
    pub(super) store: &'a S,
    pub(super) profile_root: &'a Path,
    pub(super) roots: &'a [PathBuf],
    pub(super) facade: &'a dyn HostAdmission,
    pub(super) candidate: SessionProvider,
    pub(super) max_new_bytes: u64,
    pub(super) cancellation: &'a ObservationCancellation,
    pub(super) codex_discovery:
        Option<(&'a crate::runtime::hosts::codex::CodexDiscoveryHub, &'a str)>,
}

impl<'a, S: TranscriptIngestStore + 'a> UserProviderUnit<'a, S> {
    pub(super) fn run(self) -> Pin<Box<dyn Future<Output = ProviderRunResult> + Send + 'a>> {
        Box::pin(async move {
            if self.cancellation.is_cancelled() {
                return ProviderRunResult::provider(ProviderRunOutcome::skipped());
            }
            let run = match self.candidate {
                SessionProvider::Claude => {
                    return erase_send!(self.run_claude(), ProviderRunResult).await;
                }
                SessionProvider::Codex => erase_send!(self.run_codex(), ProviderRunOutcome),
                SessionProvider::Cursor => erase_send!(self.run_cursor(), ProviderRunOutcome),
                SessionProvider::Hermes => erase_send!(self.run_hermes(), ProviderRunOutcome),
                SessionProvider::Kiro => erase_send!(self.run_kiro(), ProviderRunOutcome),
                SessionProvider::Kimi => erase_send!(self.run_kimi(), ProviderRunOutcome),
                SessionProvider::OpenCode => erase_send!(self.run_opencode(), ProviderRunOutcome),
                SessionProvider::Cline | SessionProvider::RooCode | SessionProvider::Kilo => {
                    erase_send!(self.run_cline_like(), ProviderRunOutcome)
                }
                SessionProvider::Vibe => erase_send!(self.run_vibe(), ProviderRunOutcome),
                SessionProvider::Pi => erase_send!(self.run_pi(), ProviderRunOutcome),
            };
            ProviderRunResult::provider(run.await)
        })
    }

    #[tracing::instrument(name = "sessions.ingest.user.codex", level = "trace", skip_all)]
    async fn run_codex(self) -> ProviderRunOutcome {
        let read_frontier = erase_send!(
            read_codex_discovery_frontier(self.store),
            crate::runtime::source::TranscriptIngestResult<
                crate::runtime::hosts::codex::CodexDiscoveryFrontier,
            >
        );
        let stored = match read_frontier.await {
            Ok(frontier) => frontier,
            Err(error) => {
                return ProviderRunOutcome::failed(
                    warn_transcript_catch_up_failure(
                        "codex",
                        "frontier",
                        &error,
                        "user Codex discovery frontier read failed",
                    ),
                    0,
                );
            }
        };
        let read_coverage = erase_send!(
            read_host_provider_coverage(self.facade, &ObservationScopeV1::Profile, "codex"),
            crate::runtime::source::TranscriptIngestResult<Option<HostProviderCoverage>>
        );
        let stored_coverage = match read_coverage.await {
            Ok(coverage) => coverage,
            Err(error) => {
                return ProviderRunOutcome::failed(
                    warn_transcript_catch_up_failure(
                        "codex",
                        "coverage",
                        &error,
                        "user Codex coverage read failed",
                    ),
                    0,
                );
            }
        };
        let frontier = stored.for_coverage(matches!(
            stored_coverage,
            Some(HostProviderCoverage::Complete)
        ));
        let mut sweep = SourceSweep::new("codex", self.codex_discovery);
        let ingested = erase_send!(
            try_ingest_user_codex_sessions_rotated(
                self.profile_root,
                None,
                self.roots.to_vec(),
                self.facade,
                Some(self.max_new_bytes),
                self.cancellation,
                frontier,
                self.codex_discovery,
                &mut sweep,
            ),
            crate::runtime::source::TranscriptIngestResult<super::user::CodexUserIngestOutcome>
        );
        let mut run = match ingested.await {
            Ok(result) => {
                let discovery_waiting = result.discovery_waiting;
                let outcome = result.outcome;
                let mut run = ProviderRunOutcome::bounded(
                    outcome.stats,
                    outcome.bytes_consumed,
                    outcome.deferred_by_byte_cap,
                );
                for failure in result.failures {
                    run.add_failure(failure);
                }
                let mut frontier_persisted = result.committable_frontier.is_some();
                let changed_frontier = result.committable_frontier.filter(|next| *next != stored);
                if let Some(next_frontier) = changed_frontier
                    && let persisted = erase_send!(
                        write_codex_discovery_frontier(self.store, stored, next_frontier),
                        crate::runtime::source::TranscriptIngestResult<()>
                    )
                    && let Err(error) = persisted.await
                {
                    frontier_persisted = false;
                    run.add_deferred_units(1);
                    run.add_failure(warn_transcript_catch_up_failure(
                        "codex",
                        "frontier",
                        &error,
                        "user Codex discovery frontier persistence failed",
                    ));
                }
                run.coverage_advanced = result.coverage_advanced
                    || (outcome.deferred_by_byte_cap
                        && frontier_persisted
                        && changed_frontier.is_some());
                if let Some(coverage) = codex_profile_coverage_update(
                    discovery_waiting,
                    outcome.deferred_by_byte_cap,
                    frontier_persisted,
                ) {
                    let persisted_coverage = erase_send!(
                        persist_host_provider_coverage(
                            self.facade,
                            &ObservationScopeV1::Profile,
                            "codex",
                            coverage,
                            u64::from(coverage != HostProviderCoverage::Complete),
                            None,
                        ),
                        crate::runtime::source::TranscriptIngestResult<()>
                    );
                    if let Err(coverage_error) = persisted_coverage.await {
                        run.add_failure(warn_transcript_catch_up_failure(
                            "codex",
                            "coverage",
                            &coverage_error,
                            "user Codex coverage persistence failed",
                        ));
                    }
                }
                if frontier_persisted && let Some((hub, consumer)) = self.codex_discovery {
                    run.coverage_advanced |= hub.acknowledge(consumer);
                }
                run
            }
            Err(error) => failed_observation_run(
                "codex",
                &error,
                "Codex transcript catch-up failed",
                self.max_new_bytes,
            ),
        };
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.user.cursor", level = "trace", skip_all)]
    async fn run_cursor(self) -> ProviderRunOutcome {
        let mut sweep = SourceSweep::new("cursor", self.codex_discovery);
        let mut run = cursor_provider_run_outcome(
            try_ingest_user_cursor_sessions_with_db_bounded(
                self.roots.to_vec(),
                self.facade,
                Some(self.max_new_bytes),
                self.cancellation,
                &mut sweep,
            )
            .await,
        );
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.user.hermes", level = "trace", skip_all)]
    async fn run_hermes(self) -> ProviderRunOutcome {
        let mut sweep = SourceSweep::new("hermes", self.codex_discovery);
        let Some(outcome) = hermes::ingest_user_with_sweep(
            self.facade,
            &mut sweep,
            self.roots,
            Some(self.max_new_bytes),
            self.cancellation,
        )
        .await
        else {
            return ProviderRunOutcome::skipped();
        };
        let mut run = hermes_run_outcome(outcome, false);
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.user.claude", level = "trace", skip_all)]
    async fn run_claude(self) -> ProviderRunResult {
        let mut sweep = SourceSweep::new("claude", self.codex_discovery);
        let mut run = match claude_observation::ingest_user_sessions_with_sweep(
            self.profile_root,
            None,
            self.roots.to_vec(),
            self.facade,
            Some(self.max_new_bytes),
            self.cancellation.clone(),
            &mut sweep,
        )
        .await
        {
            Ok(observation_stats) => ProviderRunResult::claude(
                claude_provider_run_outcome(&observation_stats, None, self.max_new_bytes),
                observation_stats.projected_session_ids().clone(),
            ),
            Err(error) => {
                if let Some(stats) = error.accumulated_stats() {
                    ProviderRunResult::claude(
                        claude_provider_run_outcome(stats, Some(&error), self.max_new_bytes),
                        stats.projected_session_ids().clone(),
                    )
                } else if let Some(cancelled) = cancelled_claude_provider_outcome(&error) {
                    ProviderRunResult::provider(cancelled)
                } else {
                    let failure = claude_catch_up_failure("observation", &error);
                    tracing::warn!(
                        reason_code = failure.reason_code,
                        retryable = failure.retryable,
                        "Claude observation catch-up failed"
                    );
                    ProviderRunResult::provider(ProviderRunOutcome::failed(
                        failure,
                        self.max_new_bytes,
                    ))
                }
            }
        };
        sweep.report_into(&mut run.outcome);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.user.kiro", level = "trace", skip_all)]
    async fn run_kiro(self) -> ProviderRunOutcome {
        let Some(source) = kiro::KiroSource::new() else {
            return ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, false);
        };
        let source = source.for_user_scope(self.roots.to_vec());
        let mut sweep = SourceSweep::new("kiro", self.codex_discovery);
        let mut run = match kiro::capture_kiro_snapshot_observations_with_sweep(
            self.facade,
            &source,
            self.profile_root,
            ObservationScopeV1::Profile,
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(outcome) => ProviderRunOutcome::bounded(
                TranscriptIngestStats::default(),
                outcome.bytes_consumed,
                outcome.deferred_by_byte_cap,
            ),
            Err(error) => failed_observation_run(
                "kiro",
                &error,
                "user Kiro observation catch-up failed",
                self.max_new_bytes,
            ),
        };
        sweep.report_into(&mut run);
        run
    }

    fn covered_capture(&self) -> CoveredCapture<'_> {
        CoveredCapture {
            facade: self.facade,
            root: self.profile_root,
            scope: &ObservationScopeV1::Profile,
            max_new_bytes: self.max_new_bytes,
            cancellation: self.cancellation,
            discovery: self.codex_discovery,
        }
    }

    #[tracing::instrument(name = "sessions.ingest.user.kimi", level = "trace", skip_all)]
    async fn run_kimi(self) -> ProviderRunOutcome {
        let Some(source) = kimi::KimiSource::new() else {
            return ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, false);
        };
        let source = source.for_user_scope(self.roots.to_vec());
        self.covered_capture().kimi(&source).await
    }

    #[tracing::instrument(name = "sessions.ingest.user.pi", level = "trace", skip_all)]
    async fn run_pi(self) -> ProviderRunOutcome {
        let Some(source) = pi::PiSource::new() else {
            return ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, false);
        };
        let source = source.for_user_scope(self.roots.to_vec());
        self.covered_capture().pi(&source).await
    }

    #[tracing::instrument(name = "sessions.ingest.user.opencode", level = "trace", skip_all)]
    async fn run_opencode(self) -> ProviderRunOutcome {
        let Some(source) = opencode::OpenCodeSource::new_for_user(self.roots.to_vec()) else {
            return ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, false);
        };
        self.covered_capture().opencode(&source).await
    }

    #[tracing::instrument(name = "sessions.ingest.user.cline_like", level = "trace", skip_all)]
    async fn run_cline_like(self) -> ProviderRunOutcome {
        let source = match self.candidate {
            SessionProvider::Cline => cline_like::ClineLikeSource::cline(),
            SessionProvider::RooCode => cline_like::ClineLikeSource::roo_code(),
            SessionProvider::Kilo => cline_like::ClineLikeSource::kilo(),
            _ => None,
        };
        let Some(source) = source else {
            return ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, false);
        };
        let source = source.for_user_scope(self.roots.to_vec());
        let mut sweep = SourceSweep::new(self.candidate.id(), self.codex_discovery);
        let mut run = match cline_like::capture_cline_like_snapshot_observations_with_sweep(
            self.facade,
            &source,
            self.profile_root,
            ObservationScopeV1::Profile,
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(outcome) => ProviderRunOutcome::bounded(
                TranscriptIngestStats::default(),
                outcome.bytes_consumed,
                outcome.deferred_by_byte_cap,
            ),
            Err(error) => match cancelled_provider_outcome(&error) {
                Some(cancelled) => cancelled,
                None => {
                    let failure = classify_transcript_ingest_failure(
                        self.candidate.id(),
                        "observation",
                        &error,
                    );
                    tracing::warn!(
                        provider = self.candidate.id(),
                        reason_code = failure.reason_code,
                        retryable = failure.retryable,
                        "user snapshot observation catch-up failed"
                    );
                    ProviderRunOutcome::failed(failure, self.max_new_bytes)
                }
            },
        };
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.user.vibe", level = "trace", skip_all)]
    async fn run_vibe(self) -> ProviderRunOutcome {
        let Some(source) = vibe::VibeSource::new() else {
            return ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, false);
        };
        let source = source.for_user_scope(self.roots.to_vec());
        let mut sweep = SourceSweep::new("vibe", self.codex_discovery);
        let mut run = match vibe::capture_vibe_sweep(
            self.facade,
            &source,
            self.profile_root,
            ObservationScopeV1::Profile,
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(outcome) => ProviderRunOutcome::bounded(
                TranscriptIngestStats::default(),
                outcome.bytes_consumed,
                outcome.deferred,
            ),
            Err(error) => failed_observation_run(
                "vibe",
                &error,
                "user Vibe observation catch-up failed",
                self.max_new_bytes,
            ),
        };
        sweep.report_into(&mut run);
        run
    }
}

#[cfg(test)]
mod tests {
    use crate::runtime::hosts::claude_observation::{
        ClaudeObservationIngestError, ClaudeObservationIngestStats,
    };
    use crate::runtime::shared::TranscriptIngestStats;
    use crate::runtime::source::TranscriptIngestError;

    use super::super::user::{BoundedProviderFailure, BoundedProviderOutcome};
    use super::{
        claude_provider_run_outcome, codex_profile_coverage_update, cursor_provider_run_outcome,
    };
    use crate::runtime::source::HostProviderCoverage;

    fn committed_outcome() -> BoundedProviderOutcome {
        BoundedProviderOutcome {
            stats: TranscriptIngestStats {
                sessions_upserted: 1,
                messages_upserted: 257,
            },
            bytes_consumed: 42,
            deferred_by_byte_cap: true,
        }
    }

    #[test]
    fn waiting_for_shared_codex_discovery_preserves_last_profile_coverage() {
        // Another consumer's shared scan is not evidence that a previously
        // complete profile became partial. In particular, it must not force
        // a full historical re-offer after a daemon restart.
        let durable = HostProviderCoverage::Complete;
        let update = codex_profile_coverage_update(true, true, false);
        assert_eq!(update, None);
        assert_eq!(update.unwrap_or(durable), HostProviderCoverage::Complete);

        // A real incomplete page, or a failed frontier commit, still revokes
        // completion. A successfully settled page may publish completion.
        assert_eq!(
            codex_profile_coverage_update(false, true, true),
            Some(HostProviderCoverage::Partial)
        );
        assert_eq!(
            codex_profile_coverage_update(false, false, false),
            Some(HostProviderCoverage::Partial)
        );
        assert_eq!(
            codex_profile_coverage_update(false, false, true),
            Some(HostProviderCoverage::Complete)
        );
    }

    #[test]
    fn cancelled_composer_run_keeps_committed_user_stats() {
        let outcome = cursor_provider_run_outcome(Err(BoundedProviderFailure {
            outcome: committed_outcome(),
            error: TranscriptIngestError::Cancelled { provider: "cursor" },
        }));

        assert_eq!(outcome.stats.sessions_upserted, 1);
        assert_eq!(outcome.stats.messages_upserted, 257);
        assert_eq!(outcome.bytes_consumed, 42);
        assert_eq!(outcome.deferred_units, 1);
        assert!(outcome.failures.is_empty());
    }

    #[test]
    fn failed_composer_run_keeps_committed_user_stats_and_failure() {
        let outcome = cursor_provider_run_outcome(Err(BoundedProviderFailure {
            outcome: committed_outcome(),
            error: TranscriptIngestError::InvalidFrameState { provider: "cursor" },
        }));

        assert_eq!(outcome.stats.sessions_upserted, 1);
        assert_eq!(outcome.stats.messages_upserted, 257);
        assert_eq!(outcome.failures.len(), 1);
        assert!(!outcome.succeeded());
    }

    #[test]
    fn failed_claude_projection_termination_keeps_committed_user_stats() {
        let mut stats = ClaudeObservationIngestStats::default();
        stats.transcript = TranscriptIngestStats {
            sessions_upserted: 1,
            messages_upserted: 256,
        };
        stats.observations_committed = 256;
        stats.source_bytes_scanned = 42;
        let error = ClaudeObservationIngestError::Terminated {
            stats: Box::new(stats),
            error: Box::new(ClaudeObservationIngestError::Transcript(
                TranscriptIngestError::NonDurableRecord {
                    provider: "claude",
                    offset: 0,
                    end_offset: 0,
                    reason: "registered_authority_unavailable",
                },
            )),
        };

        let outcome = claude_provider_run_outcome(
            error.accumulated_stats().expect("projection stats"),
            Some(&error),
            64,
        );

        assert_eq!(outcome.stats.sessions_upserted, 1);
        assert_eq!(outcome.stats.messages_upserted, 256);
        assert_eq!(outcome.bytes_consumed, 42);
        assert_eq!(outcome.failures.len(), 1);
    }
}
