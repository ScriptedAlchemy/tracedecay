//! Generation-bound affected-test attribution authority.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;
use std::sync::Arc;

use tracedecay_domain::telemetry::span;
use tracedecay_domain::{
    CodeGenerationId, ComponentVersion, GenerationTestAttributionV1, ProviderEvaluationStateV1,
    RelationEdgeKindV1, TestAttributionEvidenceClassV1,
};

use super::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error,
    CodeIndexPublishedGenerationV1, GenerationProviderCoverageV1, GenerationProviderReadV1,
    GenerationTestAttributionJoinReadPort, GenerationTestJoinV1, checkpoint,
};
use crate::ReportText;
use crate::test_attribution::{TestAttributionClaimV1, TestAttributionOccurrenceV1};

/// Immutable test-attribution reader derived from one sealed production code
/// generation. The reader owns no second graph or test store: it projects
/// conservative candidates from the generation's canonical relation graph and
/// retains the exact generation/test watermark produced at construction.
#[derive(Clone, Debug)]
pub struct PublishedGenerationTestAttributionAuthorityV1 {
    pub(super) generation_id: CodeGenerationId,
    pub(super) read: Arc<GenerationProviderReadV1<GenerationTestJoinV1>>,
    pub(super) root_words: Arc<[u64]>,
    pub(super) retained_bytes: u64,
}

impl PublishedGenerationTestAttributionAuthorityV1 {
    /// Current roots indexed by the published symbol ordinal.
    #[must_use]
    pub fn root_words(&self) -> Arc<[u64]> {
        Arc::clone(&self.root_words)
    }

    #[must_use]
    pub fn retained_bytes(&self) -> u64 {
        self.retained_bytes
    }
}

impl GenerationTestAttributionJoinReadPort for PublishedGenerationTestAttributionAuthorityV1 {
    fn read_test_attribution(
        &self,
        generation: &CodeGenerationId,
    ) -> Arc<GenerationProviderReadV1<GenerationTestJoinV1>> {
        if generation == &self.generation_id {
            Arc::clone(&self.read)
        } else {
            Arc::new(GenerationProviderReadV1 {
                provider_state: ProviderEvaluationStateV1::Stale,
                coverage: GenerationProviderCoverageV1::Unavailable,
                evidence: None,
            })
        }
    }
}

#[repr(C)]
struct Occurrence {
    chunk: usize,
    file: usize,
}

#[repr(C)]
struct Root {
    occurrence: usize,
    symbol: usize,
    end: usize,
}

unsafe extern "C" {
    fn td_plan_attribution(
        files: usize,
        chunks: usize,
        symbols: usize,
        edges: usize,
        limit: usize,
        context: usize,
        read: unsafe extern "C" fn(usize, usize, usize, *mut ReportText) -> u32,
        finish: unsafe extern "C" fn(
            usize,
            *const Occurrence,
            usize,
            *const Root,
            usize,
            *const usize,
            usize,
            *const u64,
            usize,
        ) -> u32,
        check: unsafe extern "C" fn(usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

pub(super) struct AttributionPlan {
    pub(super) occurrences: Vec<Arc<TestAttributionOccurrenceV1>>,
    pub(super) records: Vec<TestAttributionClaimV1>,
    pub(super) root_words: Arc<[u64]>,
}

struct Host<'a> {
    generation: &'a CodeIndexPublishedGenerationV1,
    revision: &'a ComponentVersion,
    control: &'a dyn CodeIndexExecutionControlV1,
    limit: usize,
    failure: Option<Error>,
    plan: Option<AttributionPlan>,
}

fn invalid() -> Error {
    Error::Contract("test attribution plan returned an invalid row".to_owned())
}

impl AttributionPlan {
    /// `limit` bounds the covered occurrences retained across all tests.
    pub(super) fn build(
        generation: &CodeIndexPublishedGenerationV1,
        revision: &ComponentVersion,
        limit: usize,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        const { assert!(size_of::<usize>() == size_of::<u64>()) };
        let _span = span("code_index.test_attribution.plan");
        let mut host = Host {
            generation,
            revision,
            control,
            limit,
            failure: None,
            plan: None,
        };
        // SAFETY: Blood serializes callbacks over the host, which outlives this
        // synchronous call, and retains no borrowed text.
        let (status, trap) = unsafe {
            let status = td_plan_attribution(
                generation.snapshot.files.len(),
                generation.chunks.chunks().len(),
                generation.symbols.symbols.len(),
                generation.edges().len(),
                limit,
                std::ptr::from_mut(&mut host) as usize,
                read,
                finish,
                check,
            );
            (status, blood_last_trap_code())
        };
        if let Some(error) = host.failure {
            return Err(error);
        }
        let refused = match (status, trap) {
            (1, 0) => return host.plan.ok_or_else(invalid),
            (3, 0) => return Err(Error::TestAttributionLimit),
            (4, 0) => "test attribution chunk refers to a missing snapshot file".to_owned(),
            (5, 0) => "test attribution occurrence crosses snapshot files".to_owned(),
            _ => format!("test attribution plan refused (status {status}, trap {trap})"),
        };
        Err(Error::Contract(refused))
    }
}

impl Host<'_> {
    /// Unwinding must not cross Blood frames. Keep the first failure and answer
    /// zero, which Blood refuses.
    fn answer(&mut self, answer: impl FnOnce(&mut Self) -> Result<u32, Error>) -> u32 {
        if self.failure.is_some() {
            return 0;
        }
        catch_unwind(AssertUnwindSafe(|| answer(&mut *self)))
            .unwrap_or_else(|_| {
                Err(Error::Contract(
                    "test attribution callback panicked".to_owned(),
                ))
            })
            .unwrap_or_else(|error| {
                self.failure = Some(error);
                0
            })
    }

    /// Borrow one identity. The status is 2 for a chunk without a symbol and
    /// for an annotation edge.
    fn text(&self, column: usize, row: usize) -> Option<(&str, u32)> {
        let generation = self.generation;
        let file = || generation.snapshot.files.get(row);
        let chunk = || generation.chunks.chunks().get(row);
        let symbol = || generation.symbols.symbols.get(row);
        let text = match column {
            0 => file()?.file_occurrence_id.as_str(),
            1 => file()?.logical_path.as_str(),
            2 => match &chunk()?.anchor.symbol_occurrence_id {
                Some(occurrence) => occurrence.as_str(),
                None => return Some(("", 2)),
            },
            3 => chunk()?.anchor.file_occurrence_id.as_str(),
            4 => symbol()?.occurrence.as_str(),
            5 => symbol()?.kind.as_str(),
            6 => symbol()?.simple_name.as_str(),
            7 => {
                let edge = generation.edges().get(row)?;
                let annotates = edge.kind == RelationEdgeKindV1::Annotates;
                return Some((edge.from_occurrence.as_str(), 1 + u32::from(annotates)));
            }
            8 => generation.edges().get(row)?.to_occurrence.as_str(),
            _ => return None,
        };
        Some((text, 1))
    }

    fn accept(
        &self,
        rows: &[Occurrence],
        roots: &[Root],
        covered: &[usize],
        bits: &[u64],
    ) -> Result<AttributionPlan, Error> {
        let generation = self.generation;
        let mut occurrences = Vec::with_capacity(rows.len());
        for (i, row) in rows.iter().enumerate() {
            if i % 1024 == 0 {
                checkpoint(self.control)?;
            }
            let chunk = generation
                .chunks
                .chunks()
                .get(row.chunk)
                .ok_or_else(invalid)?;
            let file = generation
                .snapshot
                .files
                .get(row.file)
                .ok_or_else(invalid)?;
            if chunk.anchor.file_occurrence_id != file.file_occurrence_id {
                return Err(invalid());
            }
            occurrences.push(Arc::new(TestAttributionOccurrenceV1 {
                occurrence_id: chunk
                    .anchor
                    .symbol_occurrence_id
                    .clone()
                    .ok_or_else(invalid)?,
                file_occurrence_id: file.file_occurrence_id.clone(),
                content_digest: file.content_digest.clone(),
            }));
        }
        if !occurrences.is_sorted_by(|a, b| a.occurrence_id < b.occurrence_id)
            || !roots.is_sorted_by(|a, b| a.occurrence < b.occurrence)
            || bits
                .iter()
                .map(|word| word.count_ones() as usize)
                .sum::<usize>()
                != roots.len()
        {
            return Err(invalid());
        }

        let mut records = Vec::with_capacity(roots.len());
        let mut start = 0;
        let evidence_class = TestAttributionEvidenceClassV1::ConservativeDependencyCandidates;
        for root in roots {
            checkpoint(self.control)?;
            let test = occurrences.get(root.occurrence).ok_or_else(invalid)?;
            let symbol = generation
                .symbols
                .symbols
                .get(root.symbol)
                .ok_or_else(invalid)?;
            let ids = covered.get(start..root.end).ok_or_else(invalid)?;
            if symbol.occurrence != test.occurrence_id
                || bits[root.symbol / 64] & (1 << (root.symbol % 64)) == 0
                || !ids.is_sorted_by(|a, b| a < b)
                || ids.binary_search(&root.occurrence).is_err()
            {
                return Err(invalid());
            }
            let mut identities = Vec::with_capacity(ids.len());
            for batch in ids.chunks(1024) {
                checkpoint(self.control)?;
                for &id in batch {
                    let occurrence = occurrences.get(id).ok_or_else(invalid)?;
                    identities.push(occurrence.occurrence_id.clone());
                }
            }
            records.push(TestAttributionClaimV1 {
                attribution: GenerationTestAttributionV1 {
                    generation_id: generation.manifest.generation_id.clone(),
                    source_revision: generation.snapshot.source_revision.clone(),
                    test_occurrence: test.occurrence_id.clone(),
                    covered_occurrences: identities,
                    evidence_class,
                    attribution_revision: self.revision.clone(),
                },
                test_row: Some(root.occurrence),
                covered_rows: ids.to_vec(),
            });
            start = root.end;
        }
        if start != covered.len() {
            return Err(invalid());
        }
        Ok(AttributionPlan {
            occurrences,
            records,
            root_words: Arc::from(bits),
        })
    }
}

unsafe extern "C" fn read(
    context: usize,
    column: usize,
    row: usize,
    field: *mut ReportText,
) -> u32 {
    // SAFETY: Blood serializes callbacks over the host `build` lends.
    let host = unsafe { &mut *(context as *mut Host<'_>) };
    host.answer(|host| {
        let (text, status) = host.text(column, row).ok_or_else(invalid)?;
        // SAFETY: Blood lends one exclusive, aligned span for this call.
        unsafe { field.write(text.into()) };
        Ok(status)
    })
}

/// The caller guarantees that Blood lends initialized elements until return.
unsafe fn lent<'a, T>(data: *const T, len: usize) -> Result<&'a [T], Error> {
    if len == 0 {
        return Ok(&[]);
    }
    if data.is_null() || !data.is_aligned() || len > isize::MAX as usize / size_of::<T>() {
        return Err(invalid());
    }
    // SAFETY: the range was checked above and the caller guarantees its lifetime.
    Ok(unsafe { slice::from_raw_parts(data, len) })
}

unsafe extern "C" fn finish(
    context: usize,
    rows: *const Occurrence,
    row_count: usize,
    roots: *const Root,
    root_count: usize,
    covered: *const usize,
    covered_count: usize,
    bits: *const u64,
    word_count: usize,
) -> u32 {
    // SAFETY: as for `read`.
    let host = unsafe { &mut *(context as *mut Host<'_>) };
    host.answer(|host| {
        if host.plan.is_some()
            || row_count > host.generation.chunks.chunks().len()
            || root_count > row_count
            || covered_count > host.limit
            || word_count != host.generation.symbols.symbols.len().div_ceil(64).max(1)
        {
            return Err(invalid());
        }
        // SAFETY: Blood lends these initialized, immutable columns for this call.
        host.plan = Some(unsafe {
            host.accept(
                lent(rows, row_count)?,
                lent(roots, root_count)?,
                lent(covered, covered_count)?,
                lent(bits, word_count)?,
            )?
        });
        Ok(1)
    })
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: as for `read`.
    let host = unsafe { &mut *(context as *mut Host<'_>) };
    host.answer(|host| checkpoint(host.control).map(|()| 1))
}
