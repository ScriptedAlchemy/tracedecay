//! Synchronous providers for the Blood generation transaction.
use std::num::NonZeroU64;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr;

use crate::capture::Roster;
use crate::selector::GenerationIndex;
use crate::{Control, Scope, blood, native_error, production_error};
use napi::Result;
use std::sync::Arc;
use tracedecay_code_index::production::{
    CodeIndexBuildPlanV1, CodeIndexCapturedFileV1, CodeIndexPublishedGenerationV1,
};
use tracedecay_process_resources::resident_memory::{
    ProcessResidentMemoryV1, ResidentMemoryComponentIdV1, ResidentMemoryKeyV1,
    ResidentMemoryReservationV1,
};

const _: fn() = || {
    fn stored<T: Send + Sync>() {}
    stored::<GenerationIndex>();
    stored::<ResidentMemoryReservationV1>();
};
const _: () =
    assert!(align_of::<GenerationIndex>() <= 16 && align_of::<ResidentMemoryReservationV1>() <= 16);

#[repr(C)]
pub(super) struct Sealed {
    index: usize,
    lease: usize,
}

unsafe extern "C" {
    fn td_assemble(
        slots: *mut Sealed,
        compatible: bool,
        roster: u64,
        index_size: usize,
        lease_size: usize,
        context: usize,
        provider: usize,
        destroy: usize,
    ) -> u32;
    fn td_release_index(slots: *mut Sealed, destroy: usize);
}

pub(crate) unsafe extern "C" fn destroy_index(index: usize, lease: usize) {
    // SAFETY: Blood detaches initialized slots before invoking this once.
    unsafe {
        ptr::drop_in_place(index as *mut GenerationIndex);
        if lease != 0 {
            ptr::drop_in_place(lease as *mut ResidentMemoryReservationV1);
        }
    }
}

impl Drop for Sealed {
    fn drop(&mut self) {
        unsafe { td_release_index(self, destroy_index as *const () as usize) }
    }
}

impl Sealed {
    pub(super) fn empty() -> Self {
        Self { index: 0, lease: 0 }
    }

    pub(super) fn as_index(&self) -> Option<&GenerationIndex> {
        // SAFETY: only a fully initialized pair escapes build. Drop needs exclusive access.
        (self.index != 0).then(|| unsafe { &*(self.index as *const GenerationIndex) })
    }
}

struct Provider<'a> {
    plan: Option<CodeIndexBuildPlanV1<'a>>,
    prepared: &'a Roster,
    scope: &'a Scope,
    memory: &'a Arc<ProcessResidentMemoryV1>,
    control: &'a Control,
    extracted: Option<CodeIndexPublishedGenerationV1>,
    error: Option<napi::Error>,
}

/// Copies for the extractor, whose files outlive this borrow.
pub(super) fn extraction_inputs(
    prepared: &Roster,
    flags: &[u8],
) -> Result<Vec<CodeIndexCapturedFileV1>> {
    let files = prepared.files()?;
    Ok(files
        .into_iter()
        .zip(flags)
        .filter(|(_, wanted)| **wanted == 1)
        .map(|(row, _)| CodeIndexCapturedFileV1 {
            file_occurrence_id: row.file.file_occurrence_id,
            source_bytes: Arc::from(row.source),
        })
        .collect())
}

impl Provider<'_> {
    unsafe fn run(
        &mut self,
        phase: u32,
        index: usize,
        lease: usize,
        charge: u64,
        flags: &[u8],
    ) -> Result<u64> {
        self.control.checkpoint()?;
        match phase {
            1 | 2 => {
                let mut plan = self
                    .plan
                    .take()
                    .ok_or_else(|| native_error("generation plan already consumed"))?;
                plan.captured_files = extraction_inputs(self.prepared, flags)?;
                self.extracted = Some(plan.materialize().map_err(production_error)?);
                Ok(1)
            }
            3 if index != 0 => {
                let extracted = self
                    .extracted
                    .take()
                    .ok_or_else(|| native_error("missing extracted generation"))?;
                let value = GenerationIndex::prepare(extracted, self.prepared, self.control)?;
                let bytes = NonZeroU64::new(value.retained_bytes())
                    .ok_or_else(|| native_error("empty resident index"))?;
                // No fallible work between initialization and acknowledging it to Blood.
                unsafe { (index as *mut GenerationIndex).write(value) };
                Ok(bytes.get())
            }
            4 if index != 0 && lease != 0 => {
                // SAFETY: reservation follows successful preparation of this exact slot.
                let value = unsafe { &*(index as *const GenerationIndex) };
                let reservation = self
                    .memory
                    .reserve(
                        ResidentMemoryKeyV1 {
                            project_id: self.scope.project.clone(),
                            worktree_id: self.scope.worktree.clone(),
                            generation_id: value.sealed.generation_id().clone(),
                            component: ResidentMemoryComponentIdV1::new("node-index-generation")
                                .map_err(native_error)?,
                        },
                        NonZeroU64::new(charge)
                            .ok_or_else(|| native_error("missing resident charge"))?,
                    )
                    .map_err(native_error)?;
                unsafe { (lease as *mut ResidentMemoryReservationV1).write(reservation) };
                Ok(1)
            }
            _ => Err(native_error("invalid index provider request")),
        }
    }
}

unsafe extern "C" fn provide(
    context: usize,
    phase: u32,
    index: usize,
    lease: usize,
    charge: u64,
    flags: *const u8,
    len: usize,
) -> u64 {
    // SAFETY: Blood lends the planned suffix read-only for this synchronous callback.
    let provider = unsafe { &mut *(context as *mut Provider<'_>) };
    let result = catch_unwind(AssertUnwindSafe(|| unsafe {
        provider.run(
            phase,
            index,
            lease,
            charge,
            std::slice::from_raw_parts(flags, len),
        )
    }));
    provider.error = Some(match result {
        Ok(Ok(value)) => return value,
        Ok(Err(error)) => error,
        Err(_) => native_error("index provider panicked"),
    });
    0
}

pub(super) fn build(
    plan: CodeIndexBuildPlanV1<'_>,
    prepared: &Roster,
    scope: &Scope,
    memory: &Arc<ProcessResidentMemoryV1>,
    control: &Control,
) -> Result<Sealed> {
    let mut slots = Sealed::empty();
    let reuse = plan.reuses_files();
    let mut provider = Provider {
        plan: Some(plan),
        prepared,
        scope,
        memory,
        control,
        extracted: None,
        error: None,
    };
    // SAFETY: the roster outlives this call, and callbacks never outlive the provider.
    let status = unsafe {
        td_assemble(
            &mut slots,
            reuse,
            prepared.handle(),
            size_of::<GenerationIndex>(),
            size_of::<ResidentMemoryReservationV1>(),
            ptr::from_mut(&mut provider) as usize,
            provide as *const () as usize,
            destroy_index as *const () as usize,
        )
    };
    if let Some(error) = provider.error {
        return Err(error);
    }
    match blood::checked(status)? {
        2 if slots.index != 0 && slots.lease != 0 => Ok(slots),
        3 => Err(native_error("cannot allocate generation storage")),
        _ => Err(native_error("invalid generation assembly")),
    }
}
