//! Blood decides ordering, uniqueness and the reused partition. Rust lends rows
//! by ordinal and builds the domain values Blood selects.

use std::cmp::Ordering;
use std::mem::size_of;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;

use rayon::prelude::*;
use tracedecay_domain::{ChangedCodeChunkV1, CodeSearchChunkId, CodeSearchChunkV1, ContentDigest};

use super::ChunkIncrementErrorV1;
use crate::chunks::CodeFileChunksV1;

unsafe extern "C" {
    fn td_first_repeated_file(
        count: usize,
        context: usize,
        compare: usize,
        found: *mut usize,
        found_len: usize,
    ) -> u32;
    fn td_sort_chunk_run(count: usize, context: usize, compare: usize, swap: usize) -> u32;
    fn td_merge_chunk_runs(
        count: usize,
        width: usize,
        context: usize,
        compare: usize,
        swap: usize,
        found: *mut usize,
        found_len: usize,
    ) -> u32;
    fn td_plan_increment(lineage: u32, before: usize, shared_files: u64) -> u32;
    fn td_merge_chunks(
        before: usize,
        after: usize,
        shared: bool,
        context: usize,
        compare: usize,
        writer: usize,
    ) -> u64;
    fn blood_last_trap_code() -> i32;
}

type Chunk = Arc<CodeSearchChunkV1>;

/// How the current generation's key relates to the prior one.
#[derive(Clone, Copy)]
pub(super) enum Lineage {
    Initial = 0,
    Successor = 1,
    SameGeneration = 2,
}

/// Blood's decision for one comparison.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Plan {
    /// Reused rows are collected and sealed from that list.
    Listed,
    /// The published parent authenticates the reused rows.
    Shared,
    Stale,
}

pub(super) struct Partition<'a> {
    pub(super) prior: &'a [Chunk],
    pub(super) current: &'a [Chunk],
    pub(super) added_or_changed: Vec<ChangedCodeChunkV1>,
    pub(super) deleted: Vec<ChangedCodeChunkV1>,
    pub(super) reused_pairs: Vec<(CodeSearchChunkId, ContentDigest)>,
}

/// Run one export and refuse a trapped or zero status.
fn call(operation: &str, export: impl FnOnce() -> u32) -> Result<u32, ChunkIncrementErrorV1> {
    let status = export();
    // SAFETY: reads this thread's status for the export that just returned.
    let trap = unsafe { blood_last_trap_code() };
    if trap != 0 || status == 0 {
        return Err(ChunkIncrementErrorV1::Table(format!(
            "chunk {operation} refused (trap {trap})"
        )));
    }
    Ok(status)
}

fn order_code(ordering: Ordering) -> u32 {
    match ordering {
        Ordering::Less => 1,
        Ordering::Greater => 2,
        Ordering::Equal => 3,
    }
}

unsafe extern "C" fn compare_occurrences(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: the file list is borrowed for the synchronous call.
    let files = unsafe { *(context as *const &[&CodeFileChunksV1]) };
    let (Some(a), Some(b)) = (files.get(i), files.get(j)) else {
        return 0;
    };
    order_code(
        a.document
            .file_occurrence_id
            .cmp(&b.document.file_occurrence_id),
    )
}

/// Index of the first file whose occurrence an earlier file already used.
pub(super) fn first_repeated_file(
    files: &[&CodeFileChunksV1],
    charge: &mut dyn FnMut(u64) -> bool,
) -> Result<Option<usize>, ChunkIncrementErrorV1> {
    let scratch = if files.len() > 1 {
        files
            .len()
            .checked_mul(size_of::<u64>())
            .and_then(|bytes| u64::try_from(bytes).ok())
            .ok_or_else(|| {
                ChunkIncrementErrorV1::Table("chunk file scratch size overflowed".to_owned())
            })?
    } else {
        0
    };
    if scratch > 0 && !charge(scratch) {
        return Err(ChunkIncrementErrorV1::Table(
            "chunk file scratch admission refused".to_owned(),
        ));
    }
    let mut found = usize::MAX;
    // SAFETY: Blood borrows the list synchronously and writes one word.
    let result = call("manifest", || unsafe {
        td_first_repeated_file(
            files.len(),
            &files as *const &[&CodeFileChunksV1] as usize,
            compare_occurrences as *const () as usize,
            &mut found,
            1,
        )
    });
    if scratch > 0 && !charge(0) {
        return Err(ChunkIncrementErrorV1::Table(
            "chunk file scratch release refused".to_owned(),
        ));
    }
    result?;
    Ok((found != usize::MAX).then_some(found))
}

unsafe extern "C" fn compare_ids(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: Blood borrows the run synchronously and serializes the callbacks.
    let rows = unsafe { &*(context as *const &mut [Chunk]) };
    let (Some(a), Some(b)) = (rows.get(i), rows.get(j)) else {
        return 0;
    };
    order_code(a.id.cmp(&b.id))
}

unsafe extern "C" fn swap_chunks(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: comparisons have finished and this callback has exclusive access.
    let rows = unsafe { &mut *(context as *mut &mut [Chunk]) };
    if i >= rows.len() || j >= rows.len() {
        return 0;
    }
    rows.swap(i, j);
    1
}

fn sort_run(mut run: &mut [Chunk]) -> Result<(), ChunkIncrementErrorV1> {
    // SAFETY: the borrowed slice is live until Blood finishes the permutation.
    call("ordering", || unsafe {
        td_sort_chunk_run(
            run.len(),
            std::ptr::from_mut(&mut run) as usize,
            compare_ids as *const () as usize,
            swap_chunks as *const () as usize,
        )
    })?;
    Ok(())
}

/// Hold construction-memory admission for the Blood ordering scratch over
/// the exact parallel-run and merge phases.
pub(super) fn order_chunks(
    chunks: &mut [Chunk],
    charge: &mut dyn FnMut(u64) -> bool,
) -> Result<Option<usize>, ChunkIncrementErrorV1> {
    let count = chunks.len();
    if count < 2 {
        return Ok(None);
    }
    let width = count.div_ceil(rayon::current_num_threads()).max(1);
    let run_bytes = run_sort_scratch_bytes(count, width)?;
    if run_bytes > 0 && !charge(run_bytes) {
        return Err(ChunkIncrementErrorV1::Table(
            "chunk run scratch admission refused".to_owned(),
        ));
    }
    let runs = chunks.par_chunks_mut(width).try_for_each(sort_run);
    if run_bytes > 0 && !charge(0) {
        return Err(ChunkIncrementErrorV1::Table(
            "chunk run scratch release refused".to_owned(),
        ));
    }
    runs?;
    let merge_bytes = merge_scratch_bytes(count, width)?;
    if merge_bytes > 0 && !charge(merge_bytes) {
        return Err(ChunkIncrementErrorV1::Table(
            "chunk merge scratch admission refused".to_owned(),
        ));
    }
    let result = merge_chunk_runs(chunks, width);
    if merge_bytes > 0 && !charge(0) {
        return Err(ChunkIncrementErrorV1::Table(
            "chunk merge scratch release refused".to_owned(),
        ));
    }
    result
}

fn run_sort_scratch_bytes(count: usize, width: usize) -> Result<u64, ChunkIncrementErrorV1> {
    if width < 2 {
        return Ok(0);
    }
    let full = count / width;
    let remainder = count % width;
    let tail = if remainder > 1 { remainder } else { 0 };
    let rows = full
        .checked_mul(width)
        .and_then(|rows| rows.checked_add(tail))
        .ok_or_else(|| {
            ChunkIncrementErrorV1::Table("chunk run scratch size overflowed".to_owned())
        })?;
    rows.checked_mul(size_of::<u64>())
        .and_then(|bytes| u64::try_from(bytes).ok())
        .ok_or_else(|| ChunkIncrementErrorV1::Table("chunk run scratch size overflowed".to_owned()))
}

fn merge_scratch_bytes(count: usize, width: usize) -> Result<u64, ChunkIncrementErrorV1> {
    if count <= width {
        return Ok(0);
    }
    count
        .checked_mul(2 * size_of::<u64>())
        .and_then(|bytes| u64::try_from(bytes).ok())
        .ok_or_else(|| {
            ChunkIncrementErrorV1::Table("chunk merge scratch size overflowed".to_owned())
        })
}

fn merge_chunk_runs(
    mut chunks: &mut [Chunk],
    width: usize,
) -> Result<Option<usize>, ChunkIncrementErrorV1> {
    let count = chunks.len();
    let mut found = usize::MAX;
    // SAFETY: as in `sort_run`; `found` receives one word.
    call("ordering", || unsafe {
        td_merge_chunk_runs(
            count,
            width,
            std::ptr::from_mut(&mut chunks) as usize,
            compare_ids as *const () as usize,
            swap_chunks as *const () as usize,
            &mut found,
            1,
        )
    })?;
    Ok((found != usize::MAX).then_some(found))
}

unsafe extern "C" fn compare_keys(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: the merge serializes access to its borrowed provider.
    let rows = unsafe { &*(context as *const Partition<'_>) };
    let (Some(a), Some(b)) = (rows.prior.get(i), rows.current.get(j)) else {
        return 0;
    };
    // Low bits identify the smaller key (both bits for equal keys).
    let order = order_code(a.id.cmp(&b.id));
    order | (u32::from(order == 3 && a.content_digest == b.content_digest) << 2)
}

unsafe extern "C" fn write_row(context: usize, kind: u32, i: usize, j: usize) -> u32 {
    // SAFETY: no other callback is active during this write.
    let rows = unsafe { &mut *(context as *mut Partition<'_>) };
    let result = catch_unwind(AssertUnwindSafe(|| {
        match kind {
            1 => {
                let old = rows.prior.get(i)?;
                rows.deleted.push(ChangedCodeChunkV1 {
                    chunk_id: old.id.clone(),
                    prior_digest: Some(old.content_digest.clone()),
                    current_digest: None,
                });
            }
            2 | 4 => {
                let new = rows.current.get(j)?;
                rows.added_or_changed.push(ChangedCodeChunkV1 {
                    chunk_id: new.id.clone(),
                    prior_digest: if kind == 4 {
                        Some(rows.prior.get(i)?.content_digest.clone())
                    } else {
                        None
                    },
                    current_digest: Some(new.content_digest.clone()),
                });
            }
            3 => {
                let new = rows.current.get(j)?;
                rows.reused_pairs
                    .push((new.id.clone(), new.content_digest.clone()));
            }
            _ => return None,
        }
        Some(())
    }));
    u32::from(matches!(result, Ok(Some(()))))
}

/// Decide how, or whether, the current manifest increments over the prior one.
pub(super) fn plan(
    lineage: Lineage,
    before: usize,
    shared_files: u64,
) -> Result<Plan, ChunkIncrementErrorV1> {
    // SAFETY: the export takes and returns scalar observations.
    let status = call("plan", || unsafe {
        td_plan_increment(lineage as u32, before, shared_files)
    })?;
    match status {
        1 => Ok(Plan::Listed),
        2 => Ok(Plan::Shared),
        3 => Ok(Plan::Stale),
        _ => Err(ChunkIncrementErrorV1::Table(format!(
            "chunk plan returned unknown status {status}"
        ))),
    }
}

/// Partition two ordered manifests and return the number of reused rows.
pub(super) fn partition(
    shared: bool,
    rows: &mut Partition<'_>,
) -> Result<u64, ChunkIncrementErrorV1> {
    let (before, after) = (rows.prior.len(), rows.current.len());
    let context = rows as *mut Partition<'_> as usize;
    // SAFETY: Blood borrows the two sorted manifests synchronously. The
    // provider writes only to the domain output and retains no row pointers.
    let (reused, trap) = unsafe {
        let count = td_merge_chunks(
            before,
            after,
            shared,
            context,
            compare_keys as *const () as usize,
            write_row as *const () as usize,
        );
        (count, blood_last_trap_code())
    };
    if trap != 0 || reused == u64::MAX {
        return Err(ChunkIncrementErrorV1::Table(format!(
            "chunk merge refused (trap {trap})"
        )));
    }
    Ok(reused)
}
