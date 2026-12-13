use std::collections::BTreeSet;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;

use tracedecay_domain::{ObservationScopeV1, ProjectId};

use crate::admission::HostAdmission;
use crate::observation::ObservationCancellation;
use crate::runtime::shared::{ProjectMembership, TranscriptIngestStats};
use crate::runtime::source::{
    HostCoverageReason, HostProviderCoverage, TranscriptDiscoveryBounds,
    persist_codex_history_frontier, persist_host_provider_coverage, read_codex_history_frontier,
    read_host_provider_coverage, run_blocking_transcript_section,
};
use crate::runtime::{
    SessionProvider, hosts::claude, hosts::claude_observation, hosts::cline_like, hosts::codex,
    hosts::cursor, hosts::cursor_composer, hosts::hermes, hosts::kimi, hosts::kiro,
    hosts::opencode, hosts::pi, hosts::vibe,
};

use super::failure::{
    ProviderRunOutcome, TranscriptCatchUpFailure, cancelled_claude_provider_outcome,
    cancelled_provider_outcome, classify_transcript_ingest_failure, claude_catch_up_failure,
    failed_observation_run, warn_transcript_catch_up_failure,
};
use super::quarantine::SourceSweep;

pub(super) const PROJECT_CATCH_UP_PROVIDERS: &[SessionProvider] = &[
    SessionProvider::Codex,
    SessionProvider::Kiro,
    SessionProvider::Kimi,
    SessionProvider::OpenCode,
    SessionProvider::Pi,
    SessionProvider::Cline,
    SessionProvider::RooCode,
    SessionProvider::Kilo,
    SessionProvider::Claude,
    SessionProvider::Cursor,
    SessionProvider::Hermes,
    SessionProvider::Vibe,
];

const MAX_CODEX_SOURCE_FAILURES_PER_PASS: usize = 8;

fn cursor_composer_run_outcome(
    composer: &cursor_composer::CursorComposerSweepOutcome,
    error: Option<&crate::runtime::source::TranscriptIngestError>,
) -> ProviderRunOutcome {
    let mut outcome = ProviderRunOutcome::bounded(
        TranscriptIngestStats {
            sessions_upserted: composer.sessions_upserted,
            messages_upserted: composer.messages_upserted,
        },
        composer.bytes_consumed,
        composer.deferred_by_byte_cap,
    );
    if let Some(error) = error.filter(|error| !error.is_cancelled()) {
        outcome.add_failure(warn_transcript_catch_up_failure(
            "cursor",
            "observation",
            error,
            "project Cursor composer observation catch-up failed",
        ));
    }
    outcome
}

fn merge_cursor_sweep_outcome(
    outcome: &mut ProviderRunOutcome,
    session_ids: &mut BTreeSet<String>,
    sweep: cursor::CursorSweepIngestOutcome,
    remaining: u64,
) {
    session_ids.extend(sweep.session_ids);
    outcome.stats.sessions_upserted = u64::try_from(session_ids.len()).unwrap_or(u64::MAX);
    outcome.stats.messages_upserted = outcome
        .stats
        .messages_upserted
        .saturating_add(sweep.stats.messages_upserted);
    outcome.bytes_consumed = outcome
        .bytes_consumed
        .saturating_add(sweep.stats.bytes_consumed);
    outcome.add_deferred_units(sweep.coverage.deferred_sessions().max(u64::from(
        sweep.stats.source_deferred || sweep.stats.bytes_consumed > remaining,
    )));
}

fn claude_provider_run_outcome(
    stats: &claude_observation::ClaudeObservationIngestStats,
    error: Option<&claude_observation::ClaudeObservationIngestError>,
    max_new_bytes: u64,
) -> ProviderRunOutcome {
    let mut outcome =
        ProviderRunOutcome::bounded(stats.transcript, stats.source_bytes_scanned, false);
    outcome.coverage_advanced = stats.advanced_coverage();
    outcome.add_deferred_units(
        stats
            .deferred_sources
            .saturating_add(u64::from(stats.source_bytes_scanned > max_new_bytes)),
    );
    if let Some(error) = error.filter(|error| !error.is_typed_cancellation()) {
        let failure = claude_catch_up_failure("observation", error);
        tracing::warn!(
            reason_code = failure.reason_code,
            retryable = failure.retryable,
            "project Claude observation catch-up failed"
        );
        outcome.add_failure(failure);
    }
    outcome
}

fn codex_source_failure_saturates_pass(failure_count: usize, retryable: bool) -> bool {
    retryable || failure_count >= MAX_CODEX_SOURCE_FAILURES_PER_PASS
}

pub(in crate::runtime) struct ProjectProviderRun<'a> {
    pub(in crate::runtime) project_root: &'a Path,
    pub(in crate::runtime) project_id: &'a ProjectId,
    pub(in crate::runtime) facade: &'a dyn HostAdmission,
    pub(in crate::runtime) scope: &'a ObservationScopeV1,
    pub(in crate::runtime) candidate: SessionProvider,
    pub(in crate::runtime) max_new_bytes: u64,
    pub(in crate::runtime) cancellation: &'a ObservationCancellation,
    pub(in crate::runtime) codex_discovery: Option<(&'a codex::CodexDiscoveryHub, &'a str)>,
}

pub(super) struct ProjectProviderRunResult {
    pub(super) outcome: ProviderRunOutcome,
    pub(super) claude_projected_session_ids: BTreeSet<String>,
}

impl ProjectProviderRunResult {
    fn provider(outcome: ProviderRunOutcome) -> Self {
        Self {
            outcome,
            claude_projected_session_ids: BTreeSet::new(),
        }
    }

    fn claude(outcome: ProviderRunOutcome, claude_projected_session_ids: BTreeSet<String>) -> Self {
        Self {
            outcome,
            claude_projected_session_ids,
        }
    }
}

impl<'a> ProjectProviderRun<'a> {
    /// Provider-run chokepoint: boxes the whole per-provider ingest future so
    /// the project catch-up loop inherits a bounded debug poll frame and no
    /// longer pins each `run()` at the call site.
    pub(super) fn run(self) -> Pin<Box<dyn Future<Output = ProjectProviderRunResult> + Send + 'a>> {
        Box::pin(async move {
            if self.cancellation.is_cancelled() {
                return ProjectProviderRunResult::provider(ProviderRunOutcome::skipped());
            }
            match self.candidate {
                SessionProvider::Codex => {
                    ProjectProviderRunResult::provider(self.run_codex().await)
                }
                SessionProvider::Kiro => ProjectProviderRunResult::provider(self.run_kiro().await),
                SessionProvider::Kimi => ProjectProviderRunResult::provider(self.run_kimi().await),
                SessionProvider::OpenCode => {
                    ProjectProviderRunResult::provider(self.run_opencode().await)
                }
                SessionProvider::Cline | SessionProvider::RooCode | SessionProvider::Kilo => {
                    ProjectProviderRunResult::provider(self.run_cline_like().await)
                }
                SessionProvider::Claude => self.run_claude().await,
                SessionProvider::Cursor => {
                    ProjectProviderRunResult::provider(self.run_cursor().await)
                }
                SessionProvider::Hermes => {
                    ProjectProviderRunResult::provider(self.run_hermes().await)
                }
                SessionProvider::Vibe => ProjectProviderRunResult::provider(self.run_vibe().await),
                SessionProvider::Pi => ProjectProviderRunResult::provider(self.run_pi().await),
            }
        })
    }

    #[tracing::instrument(name = "sessions.ingest.project.codex", level = "trace", skip_all)]
    pub(in crate::runtime) async fn run_codex(self) -> ProviderRunOutcome {
        let Some(source) = codex::CodexSource::new() else {
            return ProviderRunOutcome::skipped();
        };
        let stored = match read_codex_history_frontier(self.facade, self.scope).await {
            Ok(frontier) => frontier,
            Err(error) => {
                return ProviderRunOutcome::failed(
                    warn_transcript_catch_up_failure(
                        "codex",
                        "frontier",
                        &error,
                        "project Codex discovery frontier read failed",
                    ),
                    0,
                );
            }
        };
        let stored_coverage =
            match read_host_provider_coverage(self.facade, self.scope, "codex").await {
                Ok(coverage) => coverage,
                Err(error) => {
                    return ProviderRunOutcome::failed(
                        warn_transcript_catch_up_failure(
                            "codex",
                            "coverage",
                            &error,
                            "project Codex coverage read failed",
                        ),
                        0,
                    );
                }
            };
        let frontier = stored.for_coverage(matches!(
            stored_coverage,
            Some(HostProviderCoverage::Complete)
        ));
        let discovered = match self.codex_discovery {
            Some((hub, consumer)) => match hub
                .discover(
                    consumer,
                    &source,
                    TranscriptDiscoveryBounds::default_walk(),
                    frontier,
                )
                .await
            {
                Ok(codex::CodexDiscoveryDelivery::Ready(pass)) => Ok(pass),
                Ok(codex::CodexDiscoveryDelivery::Pending(scan)) => {
                    let mut outcome =
                        ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, true);
                    outcome.coverage_advanced = scan == codex::CodexScanProgress::Advanced;
                    return outcome;
                }
                Err(error) => Err(error),
            },
            None => run_blocking_transcript_section("codex", {
                let source = source.clone();
                move || {
                    source
                        .discover_transcript_paths_with_frontier(
                            TranscriptDiscoveryBounds::default_walk(),
                            frontier,
                        )
                        .map(Arc::new)
                }
            })
            .await
            .and_then(|pass| pass),
        };
        let pass = match discovered {
            Ok(pass) => pass,
            Err(error) => {
                return ProviderRunOutcome::failed(
                    warn_transcript_catch_up_failure(
                        "codex",
                        "discovery",
                        &error,
                        "project Codex transcript discovery failed",
                    ),
                    0,
                );
            }
        };
        let next_frontier = pass.next_frontier;
        let discovery = &pass.report;
        let mut remaining = self.max_new_bytes;
        let mut deferred = discovery.is_truncated();
        let mut frontier_committable = true;
        // Out-of-scope rollouts consume no byte budget, so a newest-first page
        // would otherwise write a cursor for every older out-of-scope day
        // before the admitted window is projected into search. Once in-scope
        // frames persisted from a rollout opened this pass, a day directory
        // that opens out of scope belongs to the next pass. In-scope days and
        // mixed days keep the pass going, so a project whose history is all in
        // scope still commits its frontier. A rollout resumed from its cursor
        // is a live tail whose earlier window is already searchable; letting
        // its appends end the pass would replay the same page while the
        // session stays active and never reach an older in-scope day.
        let mut persisted_day: Option<&Path> = None;
        let mut outcome = ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, false);
        let mut sweep = SourceSweep::new("codex", self.codex_discovery);
        for path in &discovery.paths {
            if remaining == 0 {
                deferred = true;
                frontier_committable = false;
                break;
            }
            if self.cancellation.is_cancelled() {
                deferred = true;
                frontier_committable = false;
                break;
            }
            let Some(pending) = tracing::Instrument::instrument(
                sweep.observe_file(path),
                tracing::trace_span!("sessions.ingest.project.codex.convergence_check"),
            )
            .await
            .transpose() else {
                continue;
            };
            if persisted_day.is_some_and(|day| path.parent() != Some(day)) {
                let membership = tracing::Instrument::instrument(
                    run_blocking_transcript_section("codex", {
                        let path = path.clone();
                        let project_root = self.project_root.to_path_buf();
                        move || {
                            codex::codex_rollout_project_membership(&path, &project_root)
                                == Some(ProjectMembership::NoMatch)
                        }
                    }),
                    tracing::trace_span!("sessions.ingest.project.codex.membership_check"),
                )
                .await;
                match membership {
                    Ok(false) => {}
                    Ok(true) => {
                        deferred = true;
                        frontier_committable = false;
                        break;
                    }
                    Err(error) => {
                        outcome.add_failure(warn_transcript_catch_up_failure(
                            "codex",
                            "membership",
                            &error,
                            "project Codex membership read failed",
                        ));
                        deferred = true;
                        frontier_committable = false;
                        break;
                    }
                }
            }
            let pending = match pending {
                Ok(pending) => pending,
                Err(error) => {
                    if let Some(cancelled) = cancelled_provider_outcome(&error) {
                        return cancelled;
                    }
                    let failure = warn_transcript_catch_up_failure(
                        "codex",
                        "observation",
                        &error,
                        "project Codex observation catch-up failed",
                    );
                    let stop = codex_source_failure_saturates_pass(
                        outcome.failures.len().saturating_add(1),
                        failure.retryable,
                    );
                    outcome.add_failure(failure);
                    frontier_committable = false;
                    if stop {
                        deferred = true;
                        break;
                    }
                    continue;
                }
            };
            match tracing::Instrument::instrument(
                codex::try_admit_codex_jsonl_observations_for_project_window(
                    path,
                    self.project_root,
                    self.project_id.clone(),
                    self.facade,
                    remaining,
                    self.cancellation,
                ),
                tracing::trace_span!("sessions.ingest.project.codex.admit"),
            )
            .await
            {
                Ok(progress) => {
                    if let Err(error) =
                        tracing::trace_span!("sessions.ingest.project.codex.convergence_settle")
                            .in_scope(|| {
                                pending.admitted(progress.source_deferred, progress.covered_through)
                            })
                    {
                        outcome.add_failure(warn_transcript_catch_up_failure(
                            "codex",
                            "convergence",
                            &error,
                            "project Codex rollout convergence record failed",
                        ));
                    }
                    if progress.frames_persisted > 0 && !progress.resumed {
                        persisted_day = path.parent();
                    }
                    outcome.coverage_advanced |= progress.advanced_coverage();
                    deferred |= progress.source_deferred || progress.bytes_consumed > remaining;
                    frontier_committable &=
                        !progress.source_deferred && progress.bytes_consumed <= remaining;
                    remaining = remaining.saturating_sub(progress.bytes_consumed);
                    // Only a source the admission left mid-window ends the
                    // pass: it owns the next one, and no discovery frontier may
                    // commit past it. An exhausted source must not, or a pass
                    // admits at most one source however much budget is left,
                    // never commits a frontier, and the next pass rediscovers
                    // and re-reads every source it already finished. The byte
                    // budget above is the pass bound here, exactly as it is in
                    // the profile-scope loop.
                    if progress.source_deferred {
                        deferred = true;
                        frontier_committable = false;
                        break;
                    }
                }
                Err(error) => {
                    if let Some(cancelled) = cancelled_provider_outcome(&error) {
                        return cancelled;
                    }
                    frontier_committable = false;
                    let Err(error) = sweep.refused(pending, error) else {
                        continue;
                    };
                    let failure = warn_transcript_catch_up_failure(
                        "codex",
                        "observation",
                        &error,
                        "project Codex observation catch-up failed",
                    );
                    let stop = codex_source_failure_saturates_pass(
                        outcome.failures.len().saturating_add(1),
                        failure.retryable,
                    );
                    outcome.add_failure(failure);
                    if stop {
                        deferred = true;
                        break;
                    }
                }
            }
        }
        sweep.report_into(&mut outcome);
        outcome.bytes_consumed = self.max_new_bytes.saturating_sub(remaining);
        outcome.add_deferred_units(u64::from(deferred));
        let mut frontier_persisted = frontier_committable;
        if frontier_committable
            && next_frontier != stored
            && let Err(error) =
                persist_codex_history_frontier(self.facade, self.scope, stored, next_frontier).await
        {
            frontier_persisted = false;
            outcome.add_deferred_units(1);
            outcome.add_failure(warn_transcript_catch_up_failure(
                "codex",
                "frontier",
                &error,
                "project Codex history frontier persistence failed",
            ));
        }
        outcome.coverage_advanced |= deferred && frontier_persisted && next_frontier != stored;
        let coverage = if deferred || !frontier_persisted {
            HostProviderCoverage::Partial
        } else {
            HostProviderCoverage::Complete
        };
        if let Err(error) = persist_host_provider_coverage(
            self.facade,
            self.scope,
            "codex",
            coverage,
            u64::from(coverage != HostProviderCoverage::Complete),
            None,
        )
        .await
        {
            outcome.add_failure(warn_transcript_catch_up_failure(
                "codex",
                "coverage",
                &error,
                "project Codex coverage persistence failed",
            ));
        }
        if frontier_committable
            && frontier_persisted
            && let Some((hub, consumer)) = self.codex_discovery
        {
            outcome.coverage_advanced |= hub.acknowledge(consumer);
        }
        outcome
    }

    #[tracing::instrument(name = "sessions.ingest.project.kiro", level = "trace", skip_all)]
    async fn run_kiro(self) -> ProviderRunOutcome {
        let Some(source) = kiro::KiroSource::new() else {
            return ProviderRunOutcome::skipped();
        };
        let mut sweep = SourceSweep::new("kiro", self.codex_discovery);
        let mut run = match kiro::capture_kiro_snapshot_observations_with_sweep(
            self.facade,
            &source,
            self.project_root,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(outcome) => ProviderRunOutcome::bounded(
                TranscriptIngestStats::default(),
                outcome.bytes_consumed,
                outcome.deferred_by_byte_cap || outcome.bytes_consumed > self.max_new_bytes,
            ),
            Err(error) => failed_observation_run(
                "kiro",
                &error,
                "project Kiro observation catch-up failed",
                0,
            ),
        };
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.project.kimi", level = "trace", skip_all)]
    async fn run_kimi(self) -> ProviderRunOutcome {
        let Some(source) = kimi::KimiSource::new() else {
            return ProviderRunOutcome::skipped();
        };
        let mut sweep = SourceSweep::new("kimi", self.codex_discovery);
        let mut run = match kimi::capture_kimi_sweep(
            self.facade,
            &source,
            self.project_root,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(outcome) => {
                let mut run = ProviderRunOutcome::bounded(
                    TranscriptIngestStats::default(),
                    outcome.bytes_consumed,
                    outcome.deferred,
                );
                if outcome.discovery_failures > 0 {
                    run.add_failure(TranscriptCatchUpFailure::source_discovery_partial("kimi"));
                }
                run
            }
            Err(error) => {
                if let Some(mut cancelled) = cancelled_provider_outcome(&error) {
                    sweep.report_into(&mut cancelled);
                    return cancelled;
                }
                let mut run = ProviderRunOutcome::failed(
                    warn_transcript_catch_up_failure(
                        "kimi",
                        "observation",
                        &error,
                        "project Kimi observation catch-up failed",
                    ),
                    0,
                );
                if let Err(coverage_error) = persist_host_provider_coverage(
                    self.facade,
                    self.scope,
                    "kimi",
                    HostProviderCoverage::Unavailable,
                    1,
                    None,
                )
                .await
                {
                    run.add_failure(warn_transcript_catch_up_failure(
                        "kimi",
                        "coverage",
                        &coverage_error,
                        "project Kimi coverage persistence failed",
                    ));
                }
                run
            }
        };
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.project.pi", level = "trace", skip_all)]
    async fn run_pi(self) -> ProviderRunOutcome {
        let Some(source) = pi::PiSource::new() else {
            return ProviderRunOutcome::skipped();
        };
        let mut sweep = SourceSweep::new("pi", self.codex_discovery);
        let mut run = match pi::capture_pi_sweep(
            self.facade,
            &source,
            self.project_root,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(outcome) => {
                let mut run = ProviderRunOutcome::bounded(
                    TranscriptIngestStats::default(),
                    outcome.bytes_consumed,
                    outcome.deferred,
                );
                if outcome.discovery_failures > 0 {
                    run.add_failure(TranscriptCatchUpFailure::source_discovery_partial("pi"));
                }
                run
            }
            Err(error) => {
                if let Some(mut cancelled) = cancelled_provider_outcome(&error) {
                    sweep.report_into(&mut cancelled);
                    return cancelled;
                }
                let mut run = ProviderRunOutcome::failed(
                    warn_transcript_catch_up_failure(
                        "pi",
                        "observation",
                        &error,
                        "project Pi observation catch-up failed",
                    ),
                    0,
                );
                if let Err(coverage_error) = persist_host_provider_coverage(
                    self.facade,
                    self.scope,
                    "pi",
                    HostProviderCoverage::Unavailable,
                    1,
                    None,
                )
                .await
                {
                    run.add_failure(warn_transcript_catch_up_failure(
                        "pi",
                        "coverage",
                        &coverage_error,
                        "project Pi coverage persistence failed",
                    ));
                }
                run
            }
        };
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.project.opencode", level = "trace", skip_all)]
    async fn run_opencode(self) -> ProviderRunOutcome {
        let Some(source) = opencode::OpenCodeSource::new_for_project(self.project_root) else {
            return ProviderRunOutcome::skipped();
        };
        let mut sweep = SourceSweep::new("opencode", self.codex_discovery);
        let captured = opencode::capture_opencode_observations_with_sweep(
            self.facade,
            &source,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await;
        let mut run = match captured {
            Ok(outcome) => {
                let mut run = ProviderRunOutcome::bounded(
                    outcome.stats,
                    outcome.bytes_consumed,
                    outcome.deferred_by_byte_cap
                        || outcome.scan_cancelled
                        || outcome.scan_input_bound_reached,
                );
                if outcome.scan_non_durable_units > 0 || outcome.scan_unavailable_units > 0 {
                    run.add_failure(TranscriptCatchUpFailure::source_scan_partial(
                        "opencode",
                        outcome.scan_unavailable_units > 0,
                    ));
                }
                run
            }
            Err(error) => match cancelled_provider_outcome(&error) {
                Some(cancelled) => cancelled,
                None => {
                    let mut run = ProviderRunOutcome::failed(
                        warn_transcript_catch_up_failure(
                            "opencode",
                            "observation",
                            &error,
                            "project OpenCode observation catch-up failed",
                        ),
                        0,
                    );
                    if let Err(coverage_error) = persist_host_provider_coverage(
                        self.facade,
                        self.scope,
                        "opencode",
                        HostProviderCoverage::Unavailable,
                        1,
                        Some(HostCoverageReason::DatabaseUnreadable),
                    )
                    .await
                    {
                        run.add_failure(warn_transcript_catch_up_failure(
                            "opencode",
                            "coverage",
                            &coverage_error,
                            "project OpenCode coverage persistence failed",
                        ));
                    }
                    run
                }
            },
        };
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.project.cline_like", level = "trace", skip_all)]
    async fn run_cline_like(self) -> ProviderRunOutcome {
        let source = match self.candidate {
            SessionProvider::Cline => cline_like::ClineLikeSource::cline(),
            SessionProvider::RooCode => cline_like::ClineLikeSource::roo_code(),
            SessionProvider::Kilo => cline_like::ClineLikeSource::kilo(),
            _ => None,
        };
        let Some(source) = source else {
            return ProviderRunOutcome::skipped();
        };
        let mut sweep = SourceSweep::new(self.candidate.id(), self.codex_discovery);
        let mut run = match cline_like::capture_cline_like_snapshot_observations_with_sweep(
            self.facade,
            &source,
            self.project_root,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(outcome) => ProviderRunOutcome::bounded(
                TranscriptIngestStats::default(),
                outcome.bytes_consumed,
                outcome.deferred_by_byte_cap || outcome.bytes_consumed > self.max_new_bytes,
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
                        "project snapshot observation catch-up failed"
                    );
                    ProviderRunOutcome::failed(failure, 0)
                }
            },
        };
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.project.vibe", level = "trace", skip_all)]
    async fn run_vibe(self) -> ProviderRunOutcome {
        let Some(source) = vibe::VibeSource::new() else {
            return ProviderRunOutcome::skipped();
        };
        let mut sweep = SourceSweep::new("vibe", self.codex_discovery);
        let mut run = match vibe::capture_vibe_sweep(
            self.facade,
            &source,
            self.project_root,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(outcome) => ProviderRunOutcome::bounded(
                TranscriptIngestStats::default(),
                outcome.bytes_consumed,
                outcome.deferred || outcome.bytes_consumed > self.max_new_bytes,
            ),
            Err(error) => failed_observation_run(
                "vibe",
                &error,
                "project Vibe observation catch-up failed",
                0,
            ),
        };
        sweep.report_into(&mut run);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.project.claude", level = "trace", skip_all)]
    async fn run_claude(self) -> ProjectProviderRunResult {
        let mut sweep = SourceSweep::new("claude", self.codex_discovery);
        let mut run = match ingest_project_claude_observations(
            self.project_root,
            self.project_id.clone(),
            self.facade,
            self.max_new_bytes,
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(stats) => {
                let mut outcome = claude_provider_run_outcome(&stats, None, self.max_new_bytes);
                if let Err(error) = persist_host_provider_coverage(
                    self.facade,
                    self.scope,
                    "claude",
                    if outcome.deferred_units == 0 {
                        HostProviderCoverage::Complete
                    } else {
                        HostProviderCoverage::Partial
                    },
                    outcome.deferred_units,
                    None,
                )
                .await
                {
                    outcome.add_failure(warn_transcript_catch_up_failure(
                        "claude",
                        "coverage",
                        &error,
                        "project Claude coverage persistence failed",
                    ));
                }
                ProjectProviderRunResult::claude(outcome, stats.projected_session_ids().clone())
            }
            Err(error) => {
                if let Some(stats) = error.accumulated_stats() {
                    ProjectProviderRunResult::claude(
                        claude_provider_run_outcome(stats, Some(&error), self.max_new_bytes),
                        stats.projected_session_ids().clone(),
                    )
                } else if let Some(cancelled) = cancelled_claude_provider_outcome(&error) {
                    ProjectProviderRunResult::provider(cancelled)
                } else {
                    let failure = claude_catch_up_failure("observation", &error);
                    tracing::warn!(
                        reason_code = failure.reason_code,
                        retryable = failure.retryable,
                        "project Claude observation catch-up failed"
                    );
                    ProjectProviderRunResult::provider(ProviderRunOutcome::failed(failure, 0))
                }
            }
        };
        sweep.report_into(&mut run.outcome);
        run
    }

    #[tracing::instrument(name = "sessions.ingest.project.cursor", level = "trace", skip_all)]
    async fn run_cursor(self) -> ProviderRunOutcome {
        let mut sweep = SourceSweep::new("cursor", self.codex_discovery);
        let (composer, composer_error) =
            if let Some(source) = cursor_composer::CursorComposerSource::new() {
                match source
                    .ingest_capped_with_cancellation(
                        self.facade,
                        self.project_root,
                        self.project_id.clone(),
                        cursor_composer::DEFAULT_COMPOSER_ENVELOPE_CAP,
                        Some(self.max_new_bytes),
                        self.cancellation,
                        &mut sweep,
                    )
                    .await
                {
                    Ok(outcome) => (outcome, None),
                    Err(failure) => (*failure.outcome, Some(failure.error)),
                }
            } else {
                (cursor_composer::CursorComposerSweepOutcome::default(), None)
            };
        let mut outcome = cursor_composer_run_outcome(&composer, composer_error.as_ref());
        if composer_error.is_some() || self.cancellation.is_cancelled() {
            sweep.report_into(&mut outcome);
            return outcome;
        }
        let remaining = self.max_new_bytes.saturating_sub(composer.bytes_consumed);
        let mut session_ids = composer
            .projected_session_ids
            .into_iter()
            .collect::<BTreeSet<_>>();
        let jsonl_skip_session_ids = composer.owned_session_ids;
        match cursor::try_ingest_cursor_project_sweep_capped_with_session_ids(
            self.project_root,
            self.project_id.clone(),
            self.facade,
            Some(remaining),
            jsonl_skip_session_ids,
            self.cancellation,
            &mut sweep,
        )
        .await
        {
            Ok(jsonl) => {
                merge_cursor_sweep_outcome(&mut outcome, &mut session_ids, jsonl, remaining);
            }
            Err(error) => {
                if error.is_cancelled() {
                    sweep.report_into(&mut outcome);
                    return outcome;
                }
                outcome.add_failure(warn_transcript_catch_up_failure(
                    "cursor",
                    "observation",
                    &error,
                    "project Cursor observation catch-up failed",
                ));
            }
        }
        sweep.report_into(&mut outcome);
        if let Err(error) = persist_host_provider_coverage(
            self.facade,
            self.scope,
            "cursor",
            if outcome.deferred_units == 0 {
                HostProviderCoverage::Complete
            } else {
                HostProviderCoverage::Partial
            },
            outcome.deferred_units,
            None,
        )
        .await
        {
            outcome.add_failure(warn_transcript_catch_up_failure(
                "cursor",
                "coverage",
                &error,
                "project Cursor coverage persistence failed",
            ));
        }
        outcome
    }

    #[tracing::instrument(name = "sessions.ingest.project.hermes", level = "trace", skip_all)]
    async fn run_hermes(self) -> ProviderRunOutcome {
        let mut sweep = SourceSweep::new("hermes", self.codex_discovery);
        let Some(outcome) = hermes::ingest_project_with_sweep(
            self.project_root,
            self.project_id.clone(),
            self.facade,
            &mut sweep,
            Some(self.max_new_bytes),
            self.cancellation,
        )
        .await
        else {
            return ProviderRunOutcome::skipped();
        };
        let byte_cap_exceeded = outcome.bytes_consumed > self.max_new_bytes;
        let mut run = hermes_run_outcome(outcome, byte_cap_exceeded);
        sweep.report_into(&mut run);
        run
    }
}

/// A failed Hermes `state.db` remains a retryable partial scan: destination
/// admission and SQLite availability can recover without changing the source
/// file. A session the store permanently refuses is not a failed `state.db`;
/// the run's sweep reports it. An incomplete projection drain is a deferred
/// unit.
pub(super) fn hermes_run_outcome(
    outcome: hermes::HermesSweepOutcome,
    byte_cap_exceeded: bool,
) -> ProviderRunOutcome {
    let mut run = ProviderRunOutcome::bounded(
        outcome.stats,
        outcome.bytes_consumed,
        outcome.deferred_by_byte_cap || byte_cap_exceeded,
    );
    if outcome.source_failures > 0 {
        run.add_failure(TranscriptCatchUpFailure::source_scan_partial(
            "hermes", true,
        ));
    }
    run.add_deferred_units(u64::from(outcome.projection_drain_deferred));
    run
}

async fn ingest_project_claude_observations(
    project_root: &Path,
    project_id: ProjectId,
    admission: &dyn HostAdmission,
    max_new_bytes: u64,
    cancellation: &ObservationCancellation,
    sweep: &mut SourceSweep,
) -> std::result::Result<
    claude_observation::ClaudeObservationIngestStats,
    claude_observation::ClaudeObservationIngestError,
> {
    let Some(source) = claude::ClaudeSource::new() else {
        return Ok(claude_observation::ClaudeObservationIngestStats::default());
    };
    claude_observation::ingest_source_with_sweep(
        &source,
        project_root,
        ObservationScopeV1::Project { project_id },
        admission,
        Some(max_new_bytes),
        cancellation.clone(),
        sweep,
    )
    .await
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use crate::runtime::hosts::claude_observation::{
        ClaudeObservationIngestError, ClaudeObservationIngestStats,
    };
    use crate::runtime::hosts::cursor::{
        CursorSweepCoverage, CursorSweepIngestOutcome, CursorTranscriptIngestStats,
    };
    use crate::runtime::hosts::cursor_composer::CursorComposerSweepOutcome;
    use crate::runtime::shared::TranscriptIngestStats;
    use crate::runtime::source::TranscriptIngestError;

    use super::{
        MAX_CODEX_SOURCE_FAILURES_PER_PASS, ProviderRunOutcome, claude_provider_run_outcome,
        codex_source_failure_saturates_pass, cursor_composer_run_outcome, hermes_run_outcome,
        merge_cursor_sweep_outcome,
    };
    use crate::runtime::hosts::hermes::HermesSweepOutcome;

    #[test]
    fn codex_source_failures_bound_each_provider_pass() {
        assert!(!codex_source_failure_saturates_pass(
            MAX_CODEX_SOURCE_FAILURES_PER_PASS - 1,
            false,
        ));
        assert!(codex_source_failure_saturates_pass(
            MAX_CODEX_SOURCE_FAILURES_PER_PASS,
            false,
        ));
        assert!(codex_source_failure_saturates_pass(1, true));
    }

    #[test]
    fn hermes_skipped_source_is_a_failed_pass_not_a_clean_one() {
        let mut sweep = HermesSweepOutcome {
            bytes_consumed: 12,
            source_failures: 1,
            ..HermesSweepOutcome::default()
        };
        sweep.stats.messages_upserted = 3;

        let outcome = hermes_run_outcome(sweep, false);

        assert_eq!(outcome.stats.messages_upserted, 3);
        assert_eq!(outcome.bytes_consumed, 12);
        assert_eq!(outcome.failures.len(), 1);
        assert_eq!(outcome.failures[0].reason_code, "source_scan_partial");
        assert!(outcome.failures[0].retryable);
        assert!(!outcome.succeeded());
    }

    #[test]
    fn hermes_deferred_projection_drain_is_a_deferred_unit() {
        let sweep = HermesSweepOutcome {
            projection_drain_deferred: true,
            ..HermesSweepOutcome::default()
        };

        let outcome = hermes_run_outcome(sweep, false);

        assert_eq!(outcome.deferred_units, 1);
        assert!(outcome.failures.is_empty());
    }

    #[test]
    fn cancelled_composer_run_keeps_committed_project_stats() {
        let composer = CursorComposerSweepOutcome {
            sessions_upserted: 1,
            messages_upserted: 257,
            bytes_consumed: 42,
            deferred_by_byte_cap: true,
            ..Default::default()
        };
        let error = TranscriptIngestError::Cancelled { provider: "cursor" };

        let outcome = cursor_composer_run_outcome(&composer, Some(&error));

        assert_eq!(outcome.stats.sessions_upserted, 1);
        assert_eq!(outcome.stats.messages_upserted, 257);
        assert_eq!(outcome.bytes_consumed, 42);
        assert_eq!(outcome.deferred_units, 1);
        assert!(outcome.failures.is_empty());
    }

    #[test]
    fn failed_composer_run_keeps_committed_project_stats_and_failure() {
        let composer = CursorComposerSweepOutcome {
            sessions_upserted: 1,
            messages_upserted: 256,
            ..Default::default()
        };
        let error = TranscriptIngestError::InvalidFrameState { provider: "cursor" };

        let outcome = cursor_composer_run_outcome(&composer, Some(&error));

        assert_eq!(outcome.stats.sessions_upserted, 1);
        assert_eq!(outcome.stats.messages_upserted, 256);
        assert_eq!(outcome.failures.len(), 1);
        assert!(!outcome.succeeded());
    }

    #[test]
    fn project_cursor_run_unions_cross_source_session_identity() {
        let mut outcome = ProviderRunOutcome::bounded(
            TranscriptIngestStats {
                sessions_upserted: 1,
                messages_upserted: 2,
            },
            10,
            false,
        );
        let mut session_ids = BTreeSet::from(["shared-session".to_string()]);
        let sweep = CursorSweepIngestOutcome {
            stats: CursorTranscriptIngestStats {
                sessions_upserted: 1,
                messages_upserted: 3,
                bytes_consumed: 4,
                source_deferred: true,
                observations_committed: 0,
                exact_duplicate: false,
            },
            session_ids: BTreeSet::from(["shared-session".to_string()]),
            coverage: CursorSweepCoverage::Complete,
        };

        merge_cursor_sweep_outcome(&mut outcome, &mut session_ids, sweep, 10);

        assert_eq!(outcome.stats.sessions_upserted, 1);
        assert_eq!(outcome.stats.messages_upserted, 5);
        assert_eq!(outcome.bytes_consumed, 14);
        assert_eq!(outcome.deferred_units, 1);
    }

    #[test]
    fn project_cursor_run_defers_every_session_the_sweep_lap_has_not_reached() {
        let mut outcome = ProviderRunOutcome::bounded(TranscriptIngestStats::default(), 0, false);
        let sweep = CursorSweepIngestOutcome {
            stats: CursorTranscriptIngestStats {
                source_deferred: true,
                ..CursorTranscriptIngestStats::default()
            },
            session_ids: BTreeSet::new(),
            coverage: CursorSweepCoverage::Continuing {
                resume_at: 4096,
                total: 8553,
            },
        };

        merge_cursor_sweep_outcome(&mut outcome, &mut BTreeSet::new(), sweep, 10);

        assert_eq!(outcome.deferred_units, 8553 - 4096);
    }

    #[test]
    fn cancelled_claude_projection_termination_keeps_committed_project_stats() {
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
                TranscriptIngestError::Cancelled { provider: "claude" },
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
        assert!(outcome.failures.is_empty());
    }
}
