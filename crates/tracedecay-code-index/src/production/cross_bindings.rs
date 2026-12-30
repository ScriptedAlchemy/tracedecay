//! Materialize ordinal answers against the same generation that supplied the
//! facts. One site may bind several cfg variants in a single file.
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use super::binding_facts::{Charge, checkpoint_at};
use super::resolution_view::{ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use crate::chunks::IndexedFileV1;
use crate::stored::stored_handles;

unsafe extern "C" {
    fn td_cross_bindings(
        files: *const u64,
        files_len: usize,
        imports: bool,
        context: usize,
        check: unsafe extern "C" fn(usize, u64) -> u32,
        emit: unsafe extern "C" fn(usize, usize, usize, usize, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct Hit {
    key: (usize, usize),
    target: (usize, usize),
}

#[derive(Default)]
pub(super) struct CrossBindings(Vec<Hit>);

struct Sink<'a> {
    output: &'a mut Vec<Hit>,
    charge: &'a mut Charge<'a>,
    control: &'a dyn CodeIndexExecutionControlV1,
    workspace: usize,
    failure: Option<Error>,
}

impl Sink<'_> {
    fn guard(&mut self, f: impl FnOnce(&mut Self) -> Result<(), Error>) -> u32 {
        if self.failure.is_some() {
            return 0;
        }
        self.failure = match catch_unwind(AssertUnwindSafe(|| f(self))) {
            Ok(result) => result.err(),
            Err(_) => Some(Error::Contract("cross-file callback panicked".into())),
        };
        u32::from(self.failure.is_none())
    }
}

unsafe extern "C" fn check(address: usize, bytes: u64) -> u32 {
    // SAFETY: the call is synchronous and callbacks are serialized.
    let sink = unsafe { &mut *(address as *mut Sink<'_>) };
    sink.guard(|s| {
        checkpoint(s.control)?;
        if bytes > 0 {
            let bytes = bytes as usize;
            (s.charge)(ResolutionMemoryChangeV1::Retain(bytes))?;
            s.workspace = bytes;
        }
        Ok(())
    })
}

unsafe extern "C" fn emit(
    address: usize,
    source: usize,
    ordinal: usize,
    file: usize,
    symbol: usize,
) -> u32 {
    // SAFETY: as for check. Validate the ordinals before publishing the table.
    let sink = unsafe { &mut *(address as *mut Sink<'_>) };
    sink.guard(|s| {
        checkpoint_at(s.output.len(), s.control)?;
        reserve_resolution_vec(s.output, 1, s.charge)?;
        s.output.push(Hit {
            key: (source, ordinal),
            target: (file, symbol),
        });
        Ok(())
    })
}

impl CrossBindings {
    pub(super) fn resolve(
        files: &[Arc<IndexedFileV1>],
        imports: bool,
        charge: &mut Charge<'_>,
        control: &dyn CodeIndexExecutionControlV1,
    ) -> Result<Self, Error> {
        const { assert!(size_of::<usize>() == size_of::<u64>()) };
        let mut output = Self::default();
        let handles = stored_handles(files);
        let mut sink = Sink {
            output: &mut output.0,
            charge,
            control,
            workspace: 0,
            failure: None,
        };
        // SAFETY: the files outlive the call, with one exclusive sink that
        // Blood only uses for synchronous callbacks.
        let (status, trap) = unsafe {
            let address = std::ptr::from_mut(&mut sink) as usize;
            let status = td_cross_bindings(
                handles.as_ptr(),
                handles.len(),
                imports,
                address,
                check,
                emit,
            );
            (status, blood_last_trap_code())
        };
        let Sink {
            workspace, failure, ..
        } = sink;
        let released = charge(ResolutionMemoryChangeV1::Release(workspace));
        if let Some(error) = failure {
            return Err(error);
        }
        if status != 1 || trap != 0 {
            return Err(Error::Contract(format!(
                "cross-file resolution failed (status {status}, trap {trap})"
            )));
        }
        released?;
        let mut previous: Option<&Hit> = None;
        for (i, hit) in output.0.iter().enumerate() {
            checkpoint_at(i, control)?;
            let (source, ordinal) = hit.key;
            let invalid =
                || Error::Contract(format!("invalid cross-file answer at {source}:{ordinal}"));
            let file = files.get(source).ok_or_else(invalid)?;
            let length = if imports {
                file.imports.len()
            } else {
                file.unresolved_references.len()
            };
            let (target, symbol) = hit.target;
            let candidate = files.get(target).ok_or_else(invalid)?;
            if ordinal >= length
                || previous.is_some_and(|p| {
                    p.key > hit.key || p.key == hit.key && (imports || p.target.0 != target)
                })
                || candidate.language.as_str() != file.language.as_str()
                || candidate.symbols.get(symbol).is_none()
                || (!imports && target == source)
            {
                return Err(invalid());
            }
            previous = Some(hit);
        }
        Ok(output)
    }
    pub(super) fn targets(
        &self,
        file: usize,
        ordinal: usize,
    ) -> impl Iterator<Item = (usize, usize)> + '_ {
        let key = (file, ordinal);
        let start = self.0.partition_point(|row| row.key < key);
        self.0[start..]
            .iter()
            .take_while(move |row| row.key == key)
            .map(|row| row.target)
    }
}
