//! Shared outcomes for the project and profile catch-up loops.

use std::collections::BTreeSet;
use std::path::Path;

use tracedecay_domain::ObservationScopeV1;

use crate::admission::HostAdmission;
use crate::observation::ObservationCancellation;
use crate::runtime::SessionProvider;
use crate::runtime::hosts::{codex::CodexDiscoveryHub, kimi, opencode, pi};
use crate::runtime::shared::TranscriptIngestStats;
use crate::runtime::source::{
    HostCoverageReason, HostProviderCoverage, TranscriptIngestError, persist_host_provider_coverage,
};

use super::failure::{
    ProviderRunOutcome, TranscriptCatchUpFailure, warn_transcript_catch_up_failure,
};
use super::quarantine::SourceSweep;

pub(super) struct ProviderRunResult {
    pub(super) outcome: ProviderRunOutcome,
    pub(super) claude_projected_session_ids: BTreeSet<String>,
}

impl ProviderRunResult {
    pub(super) fn provider(outcome: ProviderRunOutcome) -> Self {
        Self {
            outcome,
            claude_projected_session_ids: BTreeSet::new(),
        }
    }

    pub(super) fn claude(
        outcome: ProviderRunOutcome,
        claude_projected_session_ids: BTreeSet<String>,
    ) -> Self {
        Self {
            outcome,
            claude_projected_session_ids,
        }
    }
}

/// These hosts persist their own coverage on success. The caller selects the
/// scoped source. A cancelled capture leaves its last coverage untouched.
pub(super) struct CoveredCapture<'a> {
    pub(super) facade: &'a dyn HostAdmission,
    pub(super) root: &'a Path,
    pub(super) scope: &'a ObservationScopeV1,
    pub(super) max_new_bytes: u64,
    pub(super) cancellation: &'a ObservationCancellation,
    pub(super) discovery: Option<(&'a CodexDiscoveryHub, &'a str)>,
}

impl CoveredCapture<'_> {
    pub(super) async fn kimi(self, source: &kimi::KimiSource) -> ProviderRunOutcome {
        let provider = SessionProvider::Kimi;
        let mut sweep = SourceSweep::new(provider.id(), self.discovery);
        let result = kimi::capture_kimi_sweep(
            self.facade,
            source,
            self.root,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        .map(|capture| {
            discovery_outcome(
                provider,
                capture.bytes_consumed,
                capture.deferred,
                capture.discovery_failures,
            )
        });
        let result = result.map_err(|error| (error, self.max_new_bytes));
        self.finish(provider, sweep, result).await
    }

    pub(super) async fn pi(self, source: &pi::PiSource) -> ProviderRunOutcome {
        let provider = SessionProvider::Pi;
        let mut sweep = SourceSweep::new(provider.id(), self.discovery);
        let result = pi::capture_pi_sweep(
            self.facade,
            source,
            self.root,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        .map(|capture| {
            discovery_outcome(
                provider,
                capture.bytes_consumed,
                capture.deferred,
                capture.discovery_failures,
            )
        });
        let result = result.map_err(|failure| (failure.error, failure.bytes_charged));
        self.finish(provider, sweep, result).await
    }

    pub(super) async fn opencode(self, source: &opencode::OpenCodeSource) -> ProviderRunOutcome {
        let provider = SessionProvider::OpenCode;
        let mut sweep = SourceSweep::new(provider.id(), self.discovery);
        let result = opencode::capture_opencode_observations_with_sweep(
            self.facade,
            source,
            self.scope.clone(),
            Some(self.max_new_bytes),
            self.cancellation,
            &mut sweep,
        )
        .await
        .map(|capture| {
            let mut run = ProviderRunOutcome::bounded(
                capture.stats,
                capture.bytes_consumed,
                capture.deferred_by_byte_cap
                    || capture.scan_cancelled
                    || capture.scan_input_bound_reached,
            );
            if capture.scan_non_durable_units > 0 || capture.scan_unavailable_units > 0 {
                run.add_failure(TranscriptCatchUpFailure::source_scan_partial(
                    provider.id(),
                    capture.scan_unavailable_units > 0,
                ));
            }
            run
        });
        let result = result.map_err(|error| (error, self.max_new_bytes));
        self.finish(provider, sweep, result).await
    }

    async fn finish(
        self,
        provider: SessionProvider,
        sweep: SourceSweep,
        result: Result<ProviderRunOutcome, (TranscriptIngestError, u64)>,
    ) -> ProviderRunOutcome {
        let mut run = match result {
            Ok(run) => run,
            Err((error, _)) if error.is_cancelled() => ProviderRunOutcome::skipped(),
            Err((error, bytes_charged)) => {
                let scope = match self.scope {
                    ObservationScopeV1::Profile => "user",
                    ObservationScopeV1::Project { .. } => "project",
                };
                let id = provider.id();
                let mut run = ProviderRunOutcome::failed(
                    warn_transcript_catch_up_failure(
                        id,
                        "observation",
                        &error,
                        format_args!("{scope} {provider:?} observation catch-up failed"),
                    ),
                    bytes_charged,
                );
                let reason = (provider == SessionProvider::OpenCode)
                    .then_some(HostCoverageReason::DatabaseUnreadable);
                if let Err(error) = persist_host_provider_coverage(
                    self.facade,
                    self.scope,
                    id,
                    HostProviderCoverage::Unavailable,
                    1,
                    reason,
                )
                .await
                {
                    run.add_failure(warn_transcript_catch_up_failure(
                        id,
                        "coverage",
                        &error,
                        format_args!("{scope} {provider:?} coverage persistence failed"),
                    ));
                }
                run
            }
        };
        sweep.report_into(&mut run);
        run
    }
}

fn discovery_outcome(
    provider: SessionProvider,
    bytes_consumed: u64,
    deferred: bool,
    discovery_failures: u64,
) -> ProviderRunOutcome {
    let mut run =
        ProviderRunOutcome::bounded(TranscriptIngestStats::default(), bytes_consumed, deferred);
    if discovery_failures > 0 {
        run.add_failure(TranscriptCatchUpFailure::source_discovery_partial(
            provider.id(),
        ));
    }
    run
}
