//! Go types that implement an interface of the project. Blood reads the stored
//! files and lends its finished rows, which name symbols by their position
//! across all files.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use tracedecay_domain::CanonicalRelationEdgeV1;

use super::module_resolution::BindingIndex;
use super::resident_bytes::edge_endpoint_heap_bytes;
use super::resolution_view::{ResolutionMemoryChangeV1, reserve_resolution_vec};
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use crate::chunks::IndexedFileV1;
use crate::stored::{FileRow, StoredEdge, stored_handles};

/// An import and one file of the project directory that it names.
#[repr(C)]
struct GoProjectImport {
    import: FileRow,
    source: u32,
}

unsafe extern "C" {
    fn td_go_satisfaction(
        files: *const u64,
        files_len: usize,
        first: *const u32,
        first_len: usize,
        imports: *const GoProjectImport,
        imports_len: usize,
        context: usize,
        admit: unsafe extern "C" fn(usize, u64) -> u32,
        publish: unsafe extern "C" fn(usize, *const StoredEdge, usize) -> u32,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

type Charge<'a> = dyn FnMut(ResolutionMemoryChangeV1) -> Result<(), Error> + 'a;

struct Host<'a> {
    files: &'a [Arc<IndexedFileV1>],
    first: &'a [u32],
    charge: &'a mut Charge<'a>,
    control: &'a dyn CodeIndexExecutionControlV1,
    /// The most that Blood has held at once.
    held: usize,
    edges: Vec<CanonicalRelationEdgeV1>,
    failure: Option<Error>,
}

impl Host<'_> {
    fn admit(&mut self, bytes: usize) -> Result<(), Error> {
        if bytes == 0 {
            return checkpoint(self.control);
        }
        if bytes > self.held {
            (self.charge)(ResolutionMemoryChangeV1::Retain(bytes - self.held))?;
            self.held = bytes;
        }
        Ok(())
    }

    fn take(&mut self, rows: &[StoredEdge]) -> Result<(), Error> {
        let (files, first) = (self.files, self.first);
        let occurrence = |symbol: usize| {
            let file = first.partition_point(|&at| at as usize <= symbol) - 1;
            &files[file].symbols[symbol - first[file] as usize].occurrence
        };
        for row in rows {
            let [from, to] = row.ends().map(occurrence);
            reserve_resolution_vec(&mut self.edges, 1, self.charge)?;
            (self.charge)(ResolutionMemoryChangeV1::Retain(edge_endpoint_heap_bytes(
                from, to,
            )))?;
            self.edges.push(CanonicalRelationEdgeV1 {
                from_occurrence: from.clone(),
                to_occurrence: to.clone(),
                kind: row.kind(),
                authority: row.authority(),
                evidence_span: row.span(),
            });
        }
        Ok(())
    }

    /// # Safety
    /// `context` is the live host of the running call, which Blood uses from
    /// one thread at a time.
    unsafe fn run(context: usize, step: impl FnOnce(&mut Self) -> Result<(), Error>) -> u32 {
        // SAFETY: guaranteed by the caller.
        let host = unsafe { &mut *(context as *mut Self) };
        let result = catch_unwind(AssertUnwindSafe(|| step(host)));
        host.failure = result
            .unwrap_or_else(|_| Err(Error::Contract("Go satisfaction callback panicked".into())))
            .err();
        u32::from(host.failure.is_none())
    }
}

unsafe extern "C" fn admit(context: usize, bytes: u64) -> u32 {
    // SAFETY: Blood passes on the context that `go_satisfaction_charged` lent.
    unsafe { Host::run(context, |host| host.admit(bytes as usize)) }
}

unsafe extern "C" fn publish(context: usize, rows: *const StoredEdge, len: usize) -> u32 {
    // SAFETY: as in `admit`. Blood lends `len` rows for this call, and an empty
    // table may have a null address.
    unsafe {
        Host::run(context, |host| {
            if len == 0 {
                return Ok(());
            }
            host.take(std::slice::from_raw_parts(rows, len))
        })
    }
}

pub(super) fn go_satisfaction_charged(
    files: &[Arc<IndexedFileV1>],
    modules: &BindingIndex,
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Vec<CanonicalRelationEdgeV1>, Error> {
    let mut first = Vec::with_capacity(files.len());
    let mut symbols = 0;
    let mut imports = Vec::new();
    for (index, file) in files.iter().enumerate() {
        first.push(u32::try_from(symbols).map_err(|_| {
            Error::Contract("Go satisfaction numbers more than 2^32 symbols".into())
        })?);
        symbols += file.symbols.len();
        if file.go_method_sets.is_empty() {
            continue;
        }
        for row in 0..file.imports.len() {
            let source = modules.import(index, row)?.target as usize;
            if source < files.len() {
                imports.push(GoProjectImport {
                    import: FileRow::new(index, row),
                    source: source as u32,
                });
            }
        }
    }
    let handles = stored_handles(files);
    let mut host = Host {
        files,
        first: &first,
        charge,
        control,
        held: 0,
        edges: Vec::new(),
        failure: None,
    };
    // SAFETY: The tables and the host live through this synchronous call, and
    // both callbacks have the signatures of Blood's `GoEdges`.
    let (status, trap) = unsafe {
        let status = td_go_satisfaction(
            handles.as_ptr(),
            handles.len(),
            first.as_ptr(),
            first.len(),
            imports.as_ptr(),
            imports.len(),
            std::ptr::from_mut(&mut host) as usize,
            admit,
            publish,
        );
        (status, blood_last_trap_code())
    };
    let released = (host.charge)(ResolutionMemoryChangeV1::Release(host.held));
    if let Some(error) = host.failure {
        return Err(error);
    }
    if trap != 0 || status != 1 {
        return Err(Error::Contract(format!(
            "Go satisfaction failed (status {status}, trap {trap})"
        )));
    }
    released?;
    Ok(host.edges)
}
