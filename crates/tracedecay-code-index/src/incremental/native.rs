//! Blood decides ordering, uniqueness and the reused partition. Rust lends rows
//! by ordinal and builds the domain values Blood selects.

use std::cmp::Ordering;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex, PoisonError};

use tracedecay_domain::{
    ChangedCodeChunkSetV1, ChangedCodeChunkV1, CodeSearchChunkId, CodeSearchChunkV1, ContentDigest,
    DomainError, code_reused_partition_digest,
};

use super::{ChunkIncrementErrorV1, GenerationChunkManifestV1, noncanonical};
use crate::chunks::CodeFileChunksV1;
use crate::production::{
    CodeIndexExecutionControlV1, CodeIndexProductionErrorV1 as ProductionError, checkpoint,
};

unsafe extern "C" {
    fn td_plan_chunk_manifest(
        files: usize,
        workers: usize,
        context: usize,
        chunks: usize,
        layout: *mut ManifestLayout,
    ) -> u32;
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
    fn td_plan_increment(
        parent: bool,
        same_generation: bool,
        before: usize,
        after: usize,
        shared_files: u64,
        context: usize,
        compare: usize,
        writer: usize,
        reused: *mut u64,
        reused_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

type Chunk = Arc<CodeSearchChunkV1>;

type Charge<'a> = dyn FnMut(u64) -> Result<(), ProductionError> + 'a;

fn with_scratch<T>(
    charge: &mut Charge<'_>,
    bytes: u64,
    work: impl FnOnce() -> Result<T, ProductionError>,
) -> Result<T, ProductionError> {
    if bytes == 0 {
        return work();
    }
    charge(bytes)?;
    let result = work();
    let released = charge(0);
    let value = result?;
    released?;
    Ok(value)
}

// Blood calls these synchronously. Check both comparisons and permutation
// swaps so a large run stays interruptible after the final comparison.
struct OrderContext<'a, T> {
    rows: T,
    control: &'a dyn CodeIndexExecutionControlV1,
    steps: usize,
    failure: Option<ProductionError>,
}

impl<T> OrderContext<'_, T> {
    fn proceed(&mut self) -> bool {
        if self.failure.is_some() {
            return false;
        }
        let check = self.steps.is_multiple_of(1024);
        self.steps = self.steps.wrapping_add(1);
        if check {
            self.failure = match catch_unwind(AssertUnwindSafe(|| checkpoint(self.control))) {
                Ok(result) => result.err(),
                Err(_) => Some(ProductionError::Contract(
                    "chunk ordering checkpoint panicked".to_owned(),
                )),
            };
        }
        self.failure.is_none()
    }
}

fn order<T>(
    rows: T,
    control: &dyn CodeIndexExecutionControlV1,
    export: impl FnOnce(usize) -> u32,
) -> Result<(), ProductionError> {
    let mut context = OrderContext {
        rows,
        control,
        steps: 0,
        failure: None,
    };
    let result = call("ordering", || {
        export(std::ptr::from_mut(&mut context) as usize)
    });
    if let Some(error) = context.failure {
        return Err(error);
    }
    result.map_err(ProductionError::Increment)?;
    Ok(())
}

pub(super) enum Reuse {
    Listed(Vec<(CodeSearchChunkId, ContentDigest)>),
    Shared(u64),
}

pub(super) struct Increment {
    pub(super) added_or_changed: Vec<ChangedCodeChunkV1>,
    pub(super) deleted: Vec<ChangedCodeChunkV1>,
    pub(super) reuse: Reuse,
}

struct Partition<'a> {
    prior: &'a [Chunk],
    current: &'a [Chunk],
    added_or_changed: Vec<ChangedCodeChunkV1>,
    deleted: Vec<ChangedCodeChunkV1>,
    reused_pairs: Vec<(CodeSearchChunkId, ContentDigest)>,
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
    // SAFETY: prepare_manifest lends this context until the export returns.
    let ctx = unsafe { &mut *(context as *mut OrderContext<'_, &[&CodeFileChunksV1]>) };
    if !ctx.proceed() {
        return 0;
    }
    let (Some(a), Some(b)) = (ctx.rows.get(i), ctx.rows.get(j)) else {
        return 0;
    };
    order_code(
        a.document
            .file_occurrence_id
            .cmp(&b.document.file_occurrence_id),
    )
}

unsafe extern "C" fn chunk_count(context: usize, file: usize) -> usize {
    // SAFETY: the manifest planner borrows the files synchronously.
    let ctx = unsafe { &mut *(context as *mut OrderContext<'_, &[&CodeFileChunksV1]>) };
    if !ctx.proceed() {
        return usize::MAX;
    }
    ctx.rows
        .get(file)
        .map_or(usize::MAX, |row| row.chunks.len())
}

#[repr(C)]
#[derive(Default)]
pub(super) struct ManifestLayout {
    pub(super) capacity: usize,
    file_bytes: u64,
    width: usize,
    run_bytes: u64,
    merge_bytes: u64,
}

pub(super) fn prepare_manifest(
    files: &[&CodeFileChunksV1],
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<ManifestLayout, ProductionError> {
    let mut layout = ManifestLayout::default();
    // SAFETY: Blood borrows the file context and fills the entire layout.
    order(files, control, |context| unsafe {
        td_plan_chunk_manifest(
            files.len(),
            crate::parallelism::indexing_workers(),
            context,
            chunk_count as *const () as usize,
            &mut layout,
        )
    })?;
    let mut found = usize::MAX;
    with_scratch(charge, layout.file_bytes, || {
        // SAFETY: Blood borrows the file context and writes one word.
        order(files, control, |context| unsafe {
            td_first_repeated_file(
                files.len(),
                context,
                compare_occurrences as *const () as usize,
                &mut found,
                1,
            )
        })
    })?;
    if found != usize::MAX {
        return Err(ProductionError::Increment(
            ChunkIncrementErrorV1::DuplicateFileOccurrence(
                files[found].document.file_occurrence_id.clone(),
            ),
        ));
    }
    Ok(layout)
}

unsafe extern "C" fn compare_ids(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: each synchronous run or merge exclusively borrows its context.
    let ctx = unsafe { &mut *(context as *mut OrderContext<'_, &mut [Chunk]>) };
    if !ctx.proceed() {
        return 0;
    }
    let (Some(a), Some(b)) = (ctx.rows.get(i), ctx.rows.get(j)) else {
        return 0;
    };
    order_code(a.id.cmp(&b.id))
}

unsafe extern "C" fn swap_chunks(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: same exclusive context as compare_ids, after comparisons finish.
    let ctx = unsafe { &mut *(context as *mut OrderContext<'_, &mut [Chunk]>) };
    if !ctx.proceed() || i >= ctx.rows.len() || j >= ctx.rows.len() {
        return 0;
    }
    ctx.rows.swap(i, j);
    1
}

pub(super) fn order_chunks(
    layout: ManifestLayout,
    chunks: &mut [Chunk],
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<Option<usize>, ProductionError> {
    checkpoint(control)?;
    let count = chunks.len();
    if count < 2 {
        return Ok(None);
    }
    let width = layout.width;
    if layout.run_bytes != 0 {
        with_scratch(charge, layout.run_bytes, || {
            // Borrow disjoint runs without a second table of pointers. The
            // lock only covers splitting the slice, never the sort.
            let runs = Mutex::new(chunks.chunks_mut(width));
            let error = crate::parallelism::find_first(count.div_ceil(width), |_| {
                let Some(run) = runs.lock().unwrap_or_else(PoisonError::into_inner).next() else {
                    return Some(ProductionError::Contract("missing chunk run".into()));
                };
                let len = run.len();
                // SAFETY: parallel runs use disjoint slices until every call returns.
                order(run, control, |context| unsafe {
                    td_sort_chunk_run(
                        len,
                        context,
                        compare_ids as *const () as usize,
                        swap_chunks as *const () as usize,
                    )
                })
                .err()
            })?;
            error.map_or(Ok(()), Err)
        })?;
    }
    checkpoint(control)?;
    with_scratch(charge, layout.merge_bytes, || {
        let mut found = usize::MAX;
        // SAFETY: the parallel calls have joined and found receives one word.
        order(chunks, control, |context| unsafe {
            td_merge_chunk_runs(
                count,
                width,
                context,
                compare_ids as *const () as usize,
                swap_chunks as *const () as usize,
                &mut found,
                1,
            )
        })?;
        Ok((found != usize::MAX).then_some(found))
    })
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

pub(super) fn partition(
    prior: Option<&GenerationChunkManifestV1>,
    current: &GenerationChunkManifestV1,
    shared_files: u64,
) -> Result<Increment, ChunkIncrementErrorV1> {
    let mut rows = Partition {
        prior: prior.map_or(&[][..], GenerationChunkManifestV1::chunks),
        current: current.chunks(),
        added_or_changed: Vec::new(),
        deleted: Vec::new(),
        reused_pairs: Vec::new(),
    };
    let mut reused = 0;
    // SAFETY: the planner borrows both sorted manifests synchronously, writes
    // one count, and retains no row pointers after the callbacks return.
    let status = call("increment", || unsafe {
        td_plan_increment(
            prior.is_some(),
            prior.is_some_and(|parent| parent.generation_id() == current.generation_id()),
            rows.prior.len(),
            rows.current.len(),
            shared_files,
            std::ptr::from_mut(&mut rows) as usize,
            compare_keys as *const () as usize,
            write_row as *const () as usize,
            &mut reused,
            1,
        )
    })?;
    let reuse = match status {
        1 => Reuse::Listed(rows.reused_pairs),
        2 => Reuse::Shared(reused),
        3 => return Err(ChunkIncrementErrorV1::SameGeneration),
        _ => {
            return Err(ChunkIncrementErrorV1::Table(format!(
                "chunk plan returned unknown status {status}"
            )));
        }
    };
    Ok(Increment {
        added_or_changed: rows.added_or_changed,
        deleted: rows.deleted,
        reuse,
    })
}

/// The sealed change rows as one ascending table, without building it. Both
/// partitions are sorted and disjoint, and the merge visits rows in order, so
/// two shrinking slices are enough.
struct Affected<'a> {
    added: &'a [ChangedCodeChunkV1],
    deleted: &'a [ChangedCodeChunkV1],
    head: Option<&'a ChangedCodeChunkV1>,
    taken: usize,
}

impl<'a> Affected<'a> {
    /// Row `i`, or `None` past the end or behind the current row.
    fn at(&mut self, i: usize) -> Option<&'a ChangedCodeChunkV1> {
        while self.taken <= i {
            let source = match (self.added.first(), self.deleted.first()) {
                (Some(added), Some(deleted)) if deleted.chunk_id < added.chunk_id => {
                    &mut self.deleted
                }
                (None, _) => &mut self.deleted,
                _ => &mut self.added,
            };
            let (head, rest) = source.split_first()?;
            *source = rest;
            self.head = Some(head);
            self.taken += 1;
        }
        self.head.filter(|_| self.taken == i + 1)
    }
}

struct Complement<'a> {
    affected: Affected<'a>,
    current: &'a [Chunk],
    reused: u64,
    /// Filled only up to the capacity that was charged for it.
    listed: Vec<(&'a CodeSearchChunkId, &'a ContentDigest)>,
    refusal: Option<DomainError>,
}

unsafe extern "C" fn compare_affected(context: usize, i: usize, j: usize) -> u32 {
    // SAFETY: the synchronous merge exclusively borrows its context.
    let ctx = unsafe { &mut *(context as *mut OrderContext<'_, &mut Complement<'_>>) };
    if !ctx.proceed() {
        return 0;
    }
    let (Some(change), Some(chunk)) = (ctx.rows.affected.at(i), ctx.rows.current.get(j)) else {
        return 0;
    };
    let order = order_code(change.chunk_id.cmp(&chunk.id));
    let same = change.current_digest.as_ref() == Some(&chunk.content_digest);
    order | (u32::from(order == 3 && same) << 2)
}

unsafe extern "C" fn check_affected(context: usize, kind: u32, i: usize, j: usize) -> u32 {
    // SAFETY: same exclusive context as compare_affected, between comparisons.
    let ctx = unsafe { &mut *(context as *mut OrderContext<'_, &mut Complement<'_>>) };
    if !ctx.proceed() {
        return 0;
    }
    let rows = &mut *ctx.rows;
    match kind {
        1 | 4 => {
            let Some(change) = rows.affected.at(i) else {
                return 0;
            };
            rows.refusal = match (kind, change.current_digest.is_none()) {
                (1, true) => None,
                (1, false) => Some(DomainError::NonCanonical {
                    field: "added or changed chunk missing from current corpus",
                }),
                (_, true) => Some(DomainError::NonCanonical {
                    field: "deleted chunk still present in current corpus",
                }),
                (_, false) => Some(DomainError::DigestMismatch),
            };
        }
        2 => {
            let Some(chunk) = rows.current.get(j) else {
                return 0;
            };
            rows.reused += 1;
            // Rows past the claimed count already disprove the seal.
            if rows.listed.len() < rows.listed.capacity() {
                rows.listed.push((&chunk.id, &chunk.content_digest));
            }
        }
        3 => {}
        _ => return 0,
    }
    u32::from(rows.refusal.is_none())
}

/// Whether the chunks that `changes` leaves unaffected in `current` match its
/// reused count and, when `list` is set, its pair digest. `changes` must
/// already be validated. Only the listed pairs need scratch, which is charged
/// before it is allocated and released after it is hashed.
pub(super) fn proves_reused_complement(
    changes: &ChangedCodeChunkSetV1,
    current: &GenerationChunkManifestV1,
    list: bool,
    charge: &mut Charge<'_>,
    control: &dyn CodeIndexExecutionControlV1,
) -> Result<bool, ProductionError> {
    let current = current.chunks();
    // A forged count cannot reserve more than the manifest could fill.
    let pairs = if list {
        usize::try_from(changes.reused_count)
            .unwrap_or(usize::MAX)
            .min(current.len())
    } else {
        0
    };
    let bytes = pairs.saturating_mul(size_of::<(&CodeSearchChunkId, &ContentDigest)>());
    with_scratch(charge, bytes as u64, || {
        let mut listed = Vec::new();
        listed.try_reserve_exact(pairs).map_err(|error| {
            ProductionError::Increment(ChunkIncrementErrorV1::Table(error.to_string()))
        })?;
        let mut rows = Complement {
            affected: Affected {
                added: &changes.added_or_changed,
                deleted: &changes.deleted,
                head: None,
                taken: 0,
            },
            current,
            reused: 0,
            listed,
            refusal: None,
        };
        let mut matched = 0;
        // The affected rows stand in for the prior manifest, so a chunk only
        // the current manifest holds is one the increment claims to reuse.
        // SAFETY: the planner borrows the context synchronously, writes one
        // count, and retains no row pointers after the callbacks return.
        let planned = order(&mut rows, control, |context| unsafe {
            td_plan_increment(
                true,
                false,
                changes.added_or_changed.len() + changes.deleted.len(),
                current.len(),
                0,
                context,
                compare_affected as *const () as usize,
                check_affected as *const () as usize,
                &mut matched,
                1,
            )
        });
        if let Some(refusal) = rows.refusal {
            return Err(ProductionError::Increment(noncanonical(refusal)));
        }
        planned?;
        if rows.reused != changes.reused_count {
            return Ok(false);
        }
        if !list {
            return Ok(true);
        }
        checkpoint(control)?;
        let digest = code_reused_partition_digest(&rows.listed)
            .map_err(|error| ProductionError::Increment(noncanonical(error)))?;
        checkpoint(control)?;
        Ok(digest == changes.reused_digest)
    })
}
