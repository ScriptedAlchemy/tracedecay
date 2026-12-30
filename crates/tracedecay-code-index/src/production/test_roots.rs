//! The tests a generation confirms, as bits indexed by symbol ordinal.
//!
//! Blood selects the roots and bounds what they reach together. A generation
//! over that bound reports its tests as unknown, never as absent.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;
use std::sync::Arc;

use tracedecay_domain::{
    CodeSourceOmissionReasonV1, RelationEdgeKindV1, SnapshotFileDispositionV1,
};

use super::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error,
    CodeIndexPublishedGenerationV1, checkpoint,
};
use crate::{ReportText, is_test_file};

/// How many symbols the tests of one generation may reach, summed over the
/// tests. The largest of 107 samples from three repositories reached 12,801.
const MAX_TEST_REACH: usize = 128 * 1024;

#[repr(C)]
struct RootSymbol {
    occurrence: ReportText,
    kind: ReportText,
    name: ReportText,
    test_file: bool,
}

#[repr(C)]
struct RootEdge {
    source: ReportText,
    target: ReportText,
    annotates: bool,
}

/// One pass over borrowed rows, drained a batch at a time.
#[repr(C)]
struct RowStream {
    context: usize,
    fill: usize,
}

impl RowStream {
    fn new<I: Iterator>(rows: &mut I) -> Self {
        Self {
            context: std::ptr::from_mut(rows) as usize,
            fill: fill::<I> as *const () as usize,
        }
    }
}

unsafe extern "C" fn fill<I: Iterator>(context: usize, out: *mut I::Item, len: usize) -> usize {
    if out.is_null() {
        return usize::MAX;
    }
    // SAFETY: the caller pins the iterator for the whole export. Blood lends an
    // exclusive initialized batch of the same C layout and calls back serially.
    let (rows, out) = unsafe {
        (
            &mut *(context as *mut I),
            slice::from_raw_parts_mut(out, len),
        )
    };
    catch_unwind(AssertUnwindSafe(|| {
        let mut count = 0;
        for (slot, row) in out.iter_mut().zip(rows) {
            *slot = row;
            count += 1;
        }
        count
    }))
    .unwrap_or(usize::MAX)
}

unsafe extern "C" {
    fn td_test_roots(
        limit: usize,
        symbols: &RowStream,
        edges: &RowStream,
        context: usize,
        check: usize,
        bits: *mut u64,
        words: usize,
    ) -> u32;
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
        let roots = PublishedTestRootsV1(self.select_test_roots(MAX_TEST_REACH, control)?);
        Ok(self.test_roots.get_or_init(|| roots).clone())
    }

    pub(super) fn select_test_roots(
        &self,
        limit: usize,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Arc<[u64]>, Error> {
        let _span = tracedecay_domain::telemetry::span("code_index.test_roots");
        let test_files = self
            .files
            .iter()
            .map(|file| is_test_file(&file.logical_path))
            .collect::<Vec<_>>();
        let symbols = &self.symbols.symbols;
        let mut symbol_rows = symbols.iter().map(|row| RootSymbol {
            occurrence: row.occurrence.as_str().into(),
            kind: row.kind.as_str().into(),
            name: row.simple_name.as_str().into(),
            test_file: test_files[row.file],
        });
        let mut edge_rows = self.edges.iter().map(|edge| RootEdge {
            source: edge.from_occurrence.as_str().into(),
            target: edge.to_occurrence.as_str().into(),
            annotates: edge.kind == RelationEdgeKindV1::Annotates,
        });
        let mut bits = vec![0; symbols.len().div_ceil(64).max(1)];
        let mut host = Host {
            control,
            failure: None,
        };
        // SAFETY: both streams and the host outlive this synchronous call, the
        // borrowed texts belong to this generation, and Blood retains neither.
        let (status, trap) = unsafe {
            let status = td_test_roots(
                limit,
                &RowStream::new(&mut symbol_rows),
                &RowStream::new(&mut edge_rows),
                std::ptr::from_mut(&mut host) as usize,
                check as *const () as usize,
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
        if unread
            || !self.edge_abstentions.is_empty()
            || self.files.iter().any(|file| file.is_incomplete())
        {
            "partial"
        } else {
            "supported_completed_complete"
        }
    }
}
