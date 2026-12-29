//! Lend canonical ordinal flags and pairs to Blood's coverage walk. Blood
//! selects the test roots and owns the graph and queue; Rust keeps cancellation
//! and the attribution rows.
use super::{CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as Error, checkpoint};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::slice;

pub(super) const CALLABLE: u8 = 1;
pub(super) const TEST_MARKER: u8 = 2;
pub(super) const TEST_PATH: u8 = 4;

unsafe extern "C" {
    fn td_coverage_walk(
        nodes: usize,
        flags: *const u8,
        flags_len: usize,
        annotations: *const usize,
        annotations_len: usize,
        pairs: *const usize,
        pairs_len: usize,
        limit: usize,
        count: *mut usize,
        count_len: usize,
        context: usize,
        check: usize,
        emit: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

struct Sink<'a> {
    nodes: usize,
    last: Option<usize>,
    emitted: usize,
    remaining: usize,
    control: &'a dyn CodeIndexExecutionControlV1,
    emit: &'a mut dyn FnMut(usize, &[usize]),
    failure: Option<Error>,
}

impl Sink<'_> {
    /// Unwinding must not cross Blood frames. Keep the first failure for the
    /// caller and tell Blood to stop.
    fn guard(&mut self, run: impl FnOnce(&mut Self) -> Result<(), Error>) -> u32 {
        let outcome = catch_unwind(AssertUnwindSafe(|| run(&mut *self)))
            .unwrap_or_else(|_| Err(Error::Contract("coverage walk callback panicked".into())));
        match outcome {
            Ok(()) => 1,
            Err(error) => {
                self.failure.get_or_insert(error);
                0
            }
        }
    }

    fn accept(&mut self, root: usize, address: *const usize, len: usize) -> Result<(), Error> {
        let invalid = || Error::Contract("coverage walk emitted invalid rows".into());
        if self.last.is_some_and(|last| root <= last)
            || address.is_null()
            || !address.is_aligned()
            || len > self.nodes
            || len > self.remaining
        {
            return Err(invalid());
        }
        // SAFETY: Blood lends `len` initialized words for this call, and `len`
        // is bounded by the node count of a graph it already allocated.
        let covered = unsafe { slice::from_raw_parts(address, len) };
        if !covered.is_sorted_by(|a, b| a < b)
            || covered.last().is_none_or(|&last| last >= self.nodes)
            || covered.binary_search(&root).is_err()
        {
            return Err(invalid());
        }
        (self.emit)(root, covered);
        self.last = Some(root);
        self.emitted += 1;
        self.remaining -= len;
        Ok(())
    }
}

unsafe extern "C" fn check(context: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by `traverse`.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.guard(|sink| checkpoint(sink.control))
}

unsafe extern "C" fn emit(context: usize, root: usize, ids: *const usize, len: usize) -> u32 {
    // SAFETY: Blood serializes callbacks over the sink borrowed by `traverse`.
    let sink = unsafe { &mut *(context as *mut Sink<'_>) };
    sink.guard(|sink| sink.accept(root, ids, len))
}

/// Emit each test root in increasing order with its sorted reachable nodes,
/// itself included. A root is a callable node on a test path or annotated by a
/// test marker. `flags` may extend past `nodes` for markers outside the graph;
/// `annotations` may refer to them, `pairs` may not. `limit` bounds the total
/// emitted across all roots. Rows emitted before an error are partial and must
/// be discarded.
pub(super) fn traverse(
    nodes: usize,
    flags: &[u8],
    annotations: &[usize],
    pairs: &[usize],
    limit: usize,
    control: &dyn CodeIndexExecutionControlV1,
    emit_rows: &mut dyn FnMut(usize, &[usize]),
) -> Result<(), Error> {
    const { assert!(size_of::<usize>() == size_of::<u64>()) };
    let mut sink = Sink {
        nodes,
        last: None,
        emitted: 0,
        remaining: limit,
        control,
        emit: emit_rows,
        failure: None,
    };
    let mut count = [0usize];
    // SAFETY: the slices, the count and the sink outlive this synchronous call. Blood
    // retains no pointer, and the callbacks match the exported signatures.
    let (status, trap) = unsafe {
        let status = td_coverage_walk(
            nodes,
            flags.as_ptr(),
            flags.len(),
            annotations.as_ptr(),
            annotations.len(),
            pairs.as_ptr(),
            pairs.len(),
            limit,
            count.as_mut_ptr(),
            count.len(),
            &mut sink as *mut Sink<'_> as usize,
            check as *const () as usize,
            emit as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    if let Some(error) = sink.failure {
        return Err(error);
    }
    if trap != 0 {
        return Err(Error::Contract(format!("coverage walk trapped ({trap})")));
    }
    match status {
        1 if sink.emitted == count[0] => Ok(()),
        1 => Err(Error::Contract("coverage walk omitted roots".into())),
        2 => Err(Error::Contract(
            "coverage walk stopped without an interruption".into(),
        )),
        3 => Err(Error::TestAttributionLimit),
        _ => Err(Error::Contract("coverage walk refused its input".into())),
    }
}
