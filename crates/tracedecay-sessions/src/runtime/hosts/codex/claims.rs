use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;

use crate::observation::ObservationCancellation;
use crate::runtime::ingest::quarantine::{SourceClaim, SourceLedger};
use crate::runtime::jsonl_observation_admission::shared_jsonl_preparation_capacity;
use crate::runtime::source::{
    TranscriptIngestError, TranscriptIngestResult, run_blocking_transcript_section,
};

use super::{CodexDiscoveryPass, PROVIDER};

impl CodexDiscoveryPass {
    pub(crate) fn claims(self: &Arc<Self>, ledger: Option<SourceLedger>) -> RolloutClaims<'_> {
        RolloutClaims {
            pass: self,
            ledger,
            next: 0,
            ready: VecDeque::new(),
        }
    }
}

/// Discovery pages are shared, but convergence belongs to one consumer. Keep
/// claims local to this delivery so a replay checks the current file generation.
/// Read ahead only as far as can usefully feed JSONL preparation.
pub(crate) struct RolloutClaims<'a> {
    pass: &'a Arc<CodexDiscoveryPass>,
    ledger: Option<SourceLedger>,
    next: usize,
    ready: VecDeque<TranscriptIngestResult<(usize, SourceClaim)>>,
}

impl<'a> RolloutClaims<'a> {
    pub(crate) fn has_more(&self) -> bool {
        !self.ready.is_empty() || self.next < self.pass.report.paths.len()
    }

    pub(crate) async fn next_pending(
        &mut self,
        cancellation: &ObservationCancellation,
    ) -> Option<TranscriptIngestResult<(&'a PathBuf, SourceClaim)>> {
        if self.ready.is_empty() {
            let start = self.next;
            let first = self.pass.report.paths.get(start)?;
            let Some(ledger) = self.ledger.clone() else {
                // A detached, one-shot import has no ledger or filesystem check.
                self.next += 1;
                return SourceClaim::observe_file_blocking(None, first)
                    .map(|claim| claim.map(|claim| (first, claim)))
                    .transpose();
            };
            let pass = Arc::clone(self.pass);
            let cancel = cancellation.clone();
            let batch = run_blocking_transcript_section(PROVIDER, move || {
                let mut ready = VecDeque::new();
                let width = shared_jsonl_preparation_capacity();
                for (index, path) in pass.report.paths.iter().enumerate().skip(start) {
                    if cancel.is_cancelled() {
                        break;
                    }
                    if let Some(claim) =
                        SourceClaim::observe_file_blocking(Some(&ledger), path).transpose()
                    {
                        ready.push_back(claim.map(|claim| (index, claim)));
                        if ready.len() >= width {
                            return (index + 1, ready);
                        }
                    }
                }
                (pass.report.paths.len(), ready)
            })
            .await;
            match batch {
                Ok((next, ready)) => {
                    self.next = next;
                    self.ready = ready;
                }
                Err(error) => {
                    self.next = self.pass.report.paths.len();
                    return Some(Err(error));
                }
            }
            if start == 0
                && !cancellation.is_cancelled()
                && let Some(pin) = &self.pass._shared_page_pin
            {
                pin.start_prefetches(self.ready.iter().filter_map(|claim| {
                    claim
                        .as_ref()
                        .ok()
                        .map(|(index, _)| &self.pass.report.paths[*index])
                }));
            }
        }
        if cancellation.is_cancelled() {
            return Some(Err(TranscriptIngestError::Cancelled { provider: PROVIDER }));
        }
        self.ready
            .pop_front()
            .map(|claim| claim.map(|(index, claim)| (&self.pass.report.paths[index], claim)))
    }
}
