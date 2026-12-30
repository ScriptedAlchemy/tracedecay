//! Module answers that Blood resolves over the stored files, kept by file and
//! row until the relations are built.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;
use std::sync::Arc;

use tracedecay_domain::SymbolOccurrenceId;

use super::binding_facts::Charge;
use super::resolution_view::{ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use crate::chunks::IndexedFileV1;
use crate::stored::stored_handles;

type Check = unsafe extern "C" fn(usize, u64) -> u32;
type Publish = unsafe extern "C" fn(usize, *const u64, usize, *const BindingAnswer, usize) -> u32;

unsafe extern "C" {
    fn td_resolve_modules(
        files: *const u64,
        files_len: usize,
        group: u32,
        context: usize,
        check: Check,
        publish: Publish,
    ) -> bool;
    fn blood_last_trap_code() -> i32;
}

/// `u32::MAX` stands for an absent module or symbol.
#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub(super) struct BindingAnswer {
    module: u32,
    file: u32,
    symbol: u32,
    settled: u32,
}

impl BindingAnswer {
    /// The project file that an import names.
    pub(super) fn module<'a>(
        &self,
        files: &'a [Arc<IndexedFileV1>],
    ) -> Option<&'a Arc<IndexedFileV1>> {
        files.get(self.module as usize)
    }

    pub(super) fn occurrence(&self, files: &[Arc<IndexedFileV1>]) -> Option<SymbolOccurrenceId> {
        let file = files.get(self.file as usize)?;
        Some(file.symbols[self.symbol as usize].occurrence.clone())
    }

    /// Whether no other lookup may bind the row.
    pub(super) fn is_settled(&self) -> bool {
        self.settled != 0
    }
}

/// The rows that one table answers. Blood knows the groups by these numbers.
#[derive(Clone, Copy, Debug)]
pub(super) enum Group {
    TypeScriptReferences = 0,
    TypeScriptImports = 1,
    ModuleReferences = 2,
    PythonImports = 3,
    GoImports = 4,
}

/// The rows of file `f` are `rows[first[f]..first[f + 1]]`.
#[derive(Default)]
pub(super) struct BindingIndex {
    first: Vec<u64>,
    rows: Vec<BindingAnswer>,
}

struct ResolutionContext<'a> {
    charge: &'a mut Charge<'a>,
    control: &'a dyn CodeIndexExecutionControlV1,
    peak_bytes: usize,
    table: BindingIndex,
    failure: Option<Error>,
}

impl ResolutionContext<'_> {
    fn guard(&mut self, work: impl FnOnce(&mut Self) -> Result<(), Error>) -> u32 {
        if self.failure.is_some() {
            return 0;
        }
        self.failure = match catch_unwind(AssertUnwindSafe(|| work(self))) {
            Ok(result) => result.err(),
            Err(_) => Some(Error::Contract("module binding callback panicked".into())),
        };
        u32::from(self.failure.is_none())
    }
}

/// Zero bytes ask whether to go on. Any other number is what Blood holds now.
unsafe extern "C" fn check(context: usize, bytes: u64) -> u32 {
    // SAFETY: Blood calls serially with the context borrowed for this resolution.
    let context = unsafe { &mut *(context as *mut ResolutionContext<'_>) };
    context.guard(|context| {
        let bytes = bytes as usize;
        if bytes == 0 {
            return checkpoint(context.control);
        }
        if bytes > context.peak_bytes {
            (context.charge)(ResolutionMemoryChangeV1::Retain(bytes - context.peak_bytes))?;
            context.peak_bytes = bytes;
        }
        Ok(())
    })
}

unsafe extern "C" fn publish(
    context: usize,
    first: *const u64,
    files: usize,
    rows: *const BindingAnswer,
    count: usize,
) -> u32 {
    // SAFETY: As for check. Blood lends both complete tables for this call.
    let (context, first, rows) = unsafe {
        (
            &mut *(context as *mut ResolutionContext<'_>),
            slice::from_raw_parts(first, files),
            slice::from_raw_parts(rows, count),
        )
    };
    context.guard(|context| {
        reserve_resolution_vec(&mut context.table.first, files, context.charge)?;
        reserve_resolution_vec(&mut context.table.rows, count, context.charge)?;
        context.table.first.extend_from_slice(first);
        context.table.rows.extend_from_slice(rows);
        Ok(())
    })
}

impl BindingIndex {
    pub(super) fn resolve(
        files: &[Arc<IndexedFileV1>],
        group: Group,
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        let handles = stored_handles(files);
        let mut context = ResolutionContext {
            charge,
            control,
            peak_bytes: 0,
            table: Self::default(),
            failure: None,
        };
        let address = std::ptr::from_mut(&mut context) as usize;
        // SAFETY: Blood borrows the handles and the context for this call only,
        // and the trap is the one of the export that just returned.
        let (resolved, trap) = unsafe {
            let resolved = td_resolve_modules(
                handles.as_ptr(),
                handles.len(),
                group as u32,
                address,
                check,
                publish,
            );
            (resolved, blood_last_trap_code())
        };
        let released = match context.peak_bytes {
            0 => Ok(()),
            bytes => (context.charge)(ResolutionMemoryChangeV1::Release(bytes)),
        };
        if let Some(error) = context.failure {
            return Err(error);
        }
        if !resolved || trap != 0 {
            return Err(Error::Contract(format!(
                "{group:?} binding failed (trap {trap})"
            )));
        }
        released?;
        Ok(context.table)
    }

    pub(super) fn row(&self, file: usize, ordinal: usize) -> Result<BindingAnswer, Error> {
        let rows = self.first[file] as usize..self.first[file + 1] as usize;
        self.rows[rows].get(ordinal).copied().ok_or_else(|| {
            Error::Contract(format!("missing module answer {ordinal} for file {file}"))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{BindingIndex, Error, ResolutionContext, ResolutionMemoryChangeV1, check};
    use crate::production::UninterruptibleCodeIndexControlV1;

    #[test]
    fn sequential_stages_share_the_peak_budget_and_preserve_refusal() {
        let mut live = 0;
        let mut charge = |change: ResolutionMemoryChangeV1| {
            change.apply_with(&mut live, |next| {
                if next > 128 {
                    return Err(Error::ResidentMemoryRefused("stage budget".into()));
                }
                Ok(())
            })
        };
        let mut context = ResolutionContext {
            charge: &mut charge,
            control: &UninterruptibleCodeIndexControlV1,
            peak_bytes: 0,
            table: BindingIndex::default(),
            failure: None,
        };
        let address = std::ptr::from_mut(&mut context) as usize;
        // SAFETY: The callbacks use this live context serially.
        unsafe {
            for bytes in [8, 96, 64, 0, 128, 128] {
                assert_eq!(check(address, bytes), 1);
            }
            assert_eq!(check(address, 129), 0);
            assert_eq!(check(address, 0), 0);
        }
        assert!(matches!(
            context.failure,
            Some(Error::ResidentMemoryRefused(_))
        ));
        assert_eq!(live, 128);
    }
}
