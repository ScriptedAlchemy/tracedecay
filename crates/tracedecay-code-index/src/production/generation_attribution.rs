//! Generation-bound affected-test attribution authority.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;
use std::sync::Arc;

use tracedecay_domain::telemetry::{Span, span};
use tracedecay_domain::{
    CodeGenerationId, ComponentVersion, GenerationTestAttributionV1, ProviderEvaluationStateV1,
    RelationEdgeKindV1, TestAttributionEvidenceClassV1,
};

use super::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error,
    CodeIndexPublishedGenerationV1, GenerationProviderCoverageV1, GenerationProviderReadV1,
    GenerationTestAttributionJoinReadPort, GenerationTestJoinV1, checkpoint,
};
use crate::test_attribution::{TestAttributionOccurrenceV1, Text};

/// Immutable test-attribution reader derived from one sealed production code
/// generation. The reader owns no second graph or test store: it projects
/// conservative candidates from the generation's canonical relation graph and
/// retains the exact generation/test watermark produced at construction.
#[derive(Clone, Debug)]
pub struct PublishedGenerationTestAttributionAuthorityV1 {
    pub(super) generation_id: CodeGenerationId,
    pub(super) read: Arc<GenerationProviderReadV1<GenerationTestJoinV1>>,
    /// [`GenerationTestJoinV1::retained_bytes`] of `read`, measured at build.
    pub(super) retained_bytes: u64,
}

impl PublishedGenerationTestAttributionAuthorityV1 {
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

unsafe extern "C" {
    fn td_plan_attribution(
        files: usize,
        chunks: usize,
        symbols: usize,
        edges: usize,
        limit: usize,
        context: usize,
        read: unsafe extern "C" fn(usize, usize, usize, usize, *mut Text) -> u32,
        place: unsafe extern "C" fn(usize, usize, usize) -> u32,
        ready: unsafe extern "C" fn(usize, usize) -> u32,
        emit: unsafe extern "C" fn(usize, usize, *const usize, usize) -> u32,
        check: unsafe extern "C" fn(usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

/// The sealed rows one plan lends to Blood and the typed evidence it receives.
/// Blood scans and joins the generation, places every occurrence that owns a
/// chunk in canonical order and walks each test root over those ordinals.
pub(super) struct AttributionPlan<'a> {
    generation: &'a CodeIndexPublishedGenerationV1,
    revision: &'a ComponentVersion,
    control: &'a dyn CodeIndexExecutionControlV1,
    phase: Option<Span>,
    remaining: usize,
    roots: Option<usize>,
    last: Option<usize>,
    failure: Option<Error>,
    pub(super) occurrences: Vec<TestAttributionOccurrenceV1>,
    pub(super) attributions: Vec<GenerationTestAttributionV1>,
}

fn invalid() -> Error {
    Error::Contract("test attribution plan returned an invalid row".to_owned())
}

impl<'a> AttributionPlan<'a> {
    /// `limit` bounds the covered occurrences retained across all tests.
    pub(super) fn build(
        generation: &'a CodeIndexPublishedGenerationV1,
        revision: &'a ComponentVersion,
        limit: usize,
        control: &'a dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        const { assert!(size_of::<usize>() == size_of::<u64>()) };
        let mut plan = Self {
            generation,
            revision,
            control,
            phase: span("code_index.test_attribution.index"),
            remaining: limit,
            roots: None,
            last: None,
            failure: None,
            occurrences: Vec::new(),
            attributions: Vec::new(),
        };
        // SAFETY: Blood serializes callbacks over the plan, which outlives this
        // synchronous call, and retains no borrowed text.
        let (status, trap) = unsafe {
            let status = td_plan_attribution(
                generation.snapshot.files.len(),
                generation.chunks.chunks().len(),
                generation.symbols.symbols.len(),
                generation.edges().len(),
                limit,
                std::ptr::from_mut(&mut plan) as usize,
                read,
                place,
                ready,
                emit,
                check,
            );
            (status, blood_last_trap_code())
        };
        drop(plan.phase.take());
        if let Some(error) = plan.failure.take() {
            return Err(error);
        }
        let refused = match (status, trap) {
            (1, 0) if plan.roots == Some(plan.attributions.len()) => return Ok(plan),
            (3, 0) => return Err(Error::TestAttributionLimit),
            (4, 0) => "test attribution chunk refers to a missing snapshot file".to_owned(),
            (5, 0) => "test attribution occurrence crosses snapshot files".to_owned(),
            _ => format!("test attribution plan refused (status {status}, trap {trap})"),
        };
        Err(Error::Contract(refused))
    }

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

    fn place(&mut self, chunk: usize, file: usize) -> Option<()> {
        let anchor = &self.generation.chunks.chunks().get(chunk)?.anchor;
        let file = self.generation.snapshot.files.get(file)?;
        self.occurrences.push(TestAttributionOccurrenceV1 {
            occurrence_id: anchor.symbol_occurrence_id.clone()?,
            file_occurrence_id: file.file_occurrence_id.clone(),
            content_digest: file.content_digest.clone(),
        });
        Some(())
    }

    /// Roots must ascend, and each row must be sorted, unique and hold its root.
    fn accept(&mut self, root: usize, covered: &[usize]) -> Option<()> {
        if self.last.is_some_and(|last| root <= last)
            || !covered.is_sorted_by(|a, b| a < b)
            || covered.binary_search(&root).is_err()
        {
            return None;
        }
        let occurrence = |&row: &usize| Some(self.occurrences.get(row)?.occurrence_id.clone());
        let attribution = GenerationTestAttributionV1 {
            generation_id: self.generation.manifest.generation_id.clone(),
            source_revision: self.generation.snapshot.source_revision.clone(),
            test_occurrence: occurrence(&root)?,
            covered_occurrences: covered.iter().map(occurrence).collect::<Option<_>>()?,
            evidence_class: TestAttributionEvidenceClassV1::ConservativeDependencyCandidates,
            attribution_revision: self.revision.clone(),
        };
        self.remaining = self.remaining.checked_sub(covered.len())?;
        self.last = Some(root);
        self.attributions.push(attribution);
        Some(())
    }
}

unsafe extern "C" fn read(
    context: usize,
    column: usize,
    row: usize,
    _item: usize,
    field: *mut Text,
) -> u32 {
    // SAFETY: Blood serializes callbacks over the plan `build` lends.
    let plan = unsafe { &mut *(context as *mut AttributionPlan<'_>) };
    plan.answer(|plan| {
        let (text, status) = plan.text(column, row).ok_or_else(invalid)?;
        // SAFETY: Blood lends one exclusive, aligned span for this call.
        unsafe { field.write(text.into()) };
        Ok(status)
    })
}

unsafe extern "C" fn place(context: usize, chunk: usize, file: usize) -> u32 {
    // SAFETY: as for `read`.
    let plan = unsafe { &mut *(context as *mut AttributionPlan<'_>) };
    plan.answer(|plan| plan.place(chunk, file).map(|()| 1).ok_or_else(invalid))
}

unsafe extern "C" fn ready(context: usize, roots: usize) -> u32 {
    // SAFETY: as for `read`.
    let plan = unsafe { &mut *(context as *mut AttributionPlan<'_>) };
    plan.answer(|plan| {
        plan.roots = Some(roots);
        drop(plan.phase.take());
        plan.phase = span("code_index.test_attribution.traverse");
        Ok(1)
    })
}

unsafe extern "C" fn emit(context: usize, root: usize, ids: *const usize, len: usize) -> u32 {
    // SAFETY: as for `read`.
    let plan = unsafe { &mut *(context as *mut AttributionPlan<'_>) };
    plan.answer(|plan| {
        if ids.is_null() || !ids.is_aligned() || len > plan.occurrences.len() {
            return Err(invalid());
        }
        // SAFETY: Blood lends `len` initialized words for this call, bounded by
        // the occurrences it has placed.
        let covered = unsafe { slice::from_raw_parts(ids, len) };
        plan.accept(root, covered).map(|()| 1).ok_or_else(invalid)
    })
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: as for `read`.
    let plan = unsafe { &mut *(context as *mut AttributionPlan<'_>) };
    plan.answer(|plan| checkpoint(plan.control).map(|()| 1))
}
