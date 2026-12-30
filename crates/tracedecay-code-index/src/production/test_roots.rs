//! The tests a generation confirms, as bits indexed by symbol ordinal.
//!
//! Blood selects the roots and bounds what they reach together. A generation
//! over that bound reports its tests as unknown, never as absent.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use tracedecay_domain::{CodeSourceOmissionReasonV1, SnapshotFileDispositionV1};

use super::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error,
    CodeIndexPublishedGenerationV1, checkpoint,
};

unsafe extern "C" {
    fn td_test_roots(
        generation: u64,
        limit: usize,
        context: usize,
        check: unsafe extern "C" fn(usize) -> u32,
        words: *mut u64,
        words_len: usize,
    ) -> u32;
    fn td_incomplete_generation(generation: u64) -> bool;
    fn blood_last_trap_code() -> i32;
}

struct Host<'a> {
    control: &'a dyn CodeIndexExecutionControlV1,
    failure: Option<Error>,
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: Blood serializes these calls over the live host.
    let host = unsafe { &mut *(context as *mut Host<'_>) };
    host.failure = catch_unwind(AssertUnwindSafe(|| checkpoint(host.control)))
        .unwrap_or_else(|_| Err(Error::Contract("test root check panicked".to_owned())))
        .err();
    u32::from(host.failure.is_none())
}

/// Current test roots of one generation.
#[derive(Clone, Debug)]
pub struct PublishedTestRootsV1(Arc<[u64]>);

impl PublishedTestRootsV1 {
    /// Roots indexed by the published symbol ordinal.
    #[must_use]
    pub fn root_words(&self) -> Arc<[u64]> {
        Arc::clone(&self.0)
    }
}

impl CodeIndexPublishedGenerationV1 {
    /// Select the roots once. A refusal leaves nothing behind, so a later call
    /// may retry.
    pub fn prepare_test_attribution(
        &self,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<PublishedTestRootsV1, Error> {
        if let Some(roots) = self.test_roots.get() {
            return Ok(roots.clone());
        }
        let roots = PublishedTestRootsV1(self.select_test_roots(usize::MAX, control)?);
        Ok(self.test_roots.get_or_init(|| roots).clone())
    }

    /// `limit` can only tighten how many symbols Blood lets the tests reach.
    pub(super) fn select_test_roots(
        &self,
        limit: usize,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Arc<[u64]>, Error> {
        let _span = tracedecay_domain::telemetry::span("code_index.test_roots");
        let mut bits = vec![0; self.symbols.symbols.len().div_ceil(64).max(1)];
        let mut host = Host {
            control,
            failure: None,
        };
        // SAFETY: the host and the words outlive this synchronous call, and
        // the generation owns its handle.
        let (status, trap) = unsafe {
            let status = td_test_roots(
                self.stored(),
                limit,
                std::ptr::from_mut(&mut host) as usize,
                check,
                bits.as_mut_ptr(),
                bits.len(),
            );
            (status, blood_last_trap_code())
        };
        if let Some(error) = host.failure {
            return Err(error);
        }
        match (status, trap) {
            (1, 0) => Ok(bits.into()),
            (3, 0) => Err(Error::TestAttributionLimit),
            _ => Err(Error::Contract(format!(
                "test root selection failed (status {status}, trap {trap})"
            ))),
        }
    }

    /// How far a reader can trust the tests: `indexing` until roots exist,
    /// then `partial` if any source or relation evidence is missing.
    pub fn test_provider_state(&self) -> &'static str {
        if self.test_roots.get().is_none() {
            return "indexing";
        }
        let snapshot = &self.snapshot;
        let unread = snapshot.files.iter().any(|file| {
            matches!(
                file.disposition,
                SnapshotFileDispositionV1::Binary | SnapshotFileDispositionV1::UnsupportedLanguage
            )
        }) || snapshot
            .omitted_sources
            .iter()
            .any(|source| source.reason == CodeSourceOmissionReasonV1::UnrepresentablePath);
        // SAFETY: this generation keeps its handle live for the call.
        if unread || unsafe { td_incomplete_generation(self.stored()) } {
            "partial"
        } else {
            "supported_completed_complete"
        }
    }
}
