use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, PoisonError};

use crate::observation::ObservationCancellation;
use crate::runtime::ingest::quarantine::{SourceClaim, SourceLedger};
use crate::runtime::jsonl_observation_admission::shared_jsonl_preparation_capacity;
use crate::runtime::source::{
    TranscriptIngestError, TranscriptIngestResult, run_blocking_transcript_section,
};

use super::{CodexDiscoveryHub, CodexDiscoveryPass, PROVIDER};

impl CodexDiscoveryPass {
    pub(crate) fn claims<'a>(
        self: &'a Arc<Self>,
        discovery: Option<(&'a CodexDiscoveryHub, &'a str)>,
    ) -> RolloutClaims<'a> {
        let mut start = 0;
        let ledger = discovery.and_then(|(hub, consumer)| {
            let mut state = hub.inner.lock().unwrap_or_else(PoisonError::into_inner);
            let registered = state.consumers.get_mut(consumer)?;
            if let Some(page) = &mut registered.awaiting_ack
                && Arc::ptr_eq(&page.pass, self)
            {
                start = std::mem::take(&mut page.resume_at);
            }
            Some(registered.sources.clone())
        });
        RolloutClaims {
            pass: self,
            discovery,
            ledger,
            start,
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
    discovery: Option<(&'a CodexDiscoveryHub, &'a str)>,
    ledger: Option<SourceLedger>,
    start: usize,
    next: usize,
    ready: VecDeque<(usize, TranscriptIngestResult<SourceClaim>)>,
}

impl<'a> RolloutClaims<'a> {
    pub(crate) fn has_more(&self) -> bool {
        !self.ready.is_empty() || self.next < self.pass.report.paths.len()
    }

    /// Resume where the grant ran out, including any unconsumed read-ahead.
    /// A retry still makes a full lap before acknowledging the page. Edits to
    /// the earlier files therefore cannot hide behind a durable frontier.
    pub(crate) fn defer_remaining(&self) {
        let Some((hub, consumer)) = self.discovery else {
            return;
        };
        let mut state = hub.inner.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(page) = state
            .consumers
            .get_mut(consumer)
            .and_then(|s| s.awaiting_ack.as_mut())
            && Arc::ptr_eq(&page.pass, self.pass)
            && self.has_more()
        {
            page.resume_at = self.ready.front().map_or_else(
                || (self.start + self.next) % self.pass.report.paths.len(),
                |(index, _)| *index,
            );
        }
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
            let resume = self.start;
            let pass = Arc::clone(self.pass);
            let cancel = cancellation.clone();
            let batch = run_blocking_transcript_section(PROVIDER, move || {
                let mut ready = VecDeque::new();
                let width = shared_jsonl_preparation_capacity();
                let len = pass.report.paths.len();
                for offset in start..len {
                    let index = (resume + offset) % len;
                    let path = &pass.report.paths[index];
                    if cancel.is_cancelled() {
                        break;
                    }
                    if let Some(claim) =
                        SourceClaim::observe_file_blocking(Some(&ledger), path).transpose()
                    {
                        ready.push_back((index, claim));
                        if ready.len() >= width {
                            return (offset + 1, ready);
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
                pin.start_prefetches(self.ready.iter().filter_map(|(index, claim)| {
                    claim.as_ref().ok().map(|_| &self.pass.report.paths[*index])
                }));
            }
        }
        if cancellation.is_cancelled() {
            return Some(Err(TranscriptIngestError::Cancelled { provider: PROVIDER }));
        }
        self.ready
            .pop_front()
            .map(|(index, claim)| claim.map(|claim| (&self.pass.report.paths[index], claim)))
    }
}
