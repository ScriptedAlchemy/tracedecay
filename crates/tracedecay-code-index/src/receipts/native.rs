//! Blood decides replay rules, chunk order and receipt verdicts. Rust lends
//! typed rows by ordinal, serializes them and names the chunk at fault.

use std::cmp::Ordering;
use std::panic::{AssertUnwindSafe, catch_unwind};

use serde::ser::{Error as _, SerializeSeq, Serializer};
use tracedecay_domain::{
    ChangedCodeChunkV1, CodeChunkProjectionReceiptV1, ProjectionBatchRequestV1,
    ProjectionOperationV1, ProjectionOutcomeV1, ProjectionReplayReasonV1,
};

use super::{ProjectionReceiptErrorV1 as ReceiptError, ReplayBoundary, applied_receipt};

unsafe extern "C" {
    fn td_projection_replay(
        publishing: bool,
        key: u32,
        reason: u32,
        reused: u64,
        deleted: usize,
    ) -> u32;
    fn td_replay_changed_chunks(
        upserts: usize,
        removals: usize,
        context: usize,
        compare: usize,
        change: usize,
        sink: usize,
        emit: usize,
    ) -> u32;
    fn td_verify_receipts(
        receipts: usize,
        upserts: usize,
        removals: usize,
        context: usize,
        compare: usize,
        change: usize,
        identity: usize,
        row: usize,
        fault: *mut u64,
        fault_len: usize,
    ) -> u32;
    fn blood_last_trap_code() -> i32;
}

const UPSERTED: u32 = 1;
const DELETED: u32 = 2;

fn refused(operation: &str, status: u32, trap: i32) -> ReceiptError {
    ReceiptError::Contract(format!(
        "projection {operation} refused (status {status}, trap {trap})"
    ))
}

/// Whether the request may replay its changes under the target key.
pub(super) fn check_replay(
    request: &ProjectionBatchRequestV1,
    boundary: ReplayBoundary,
) -> Result<(), ReceiptError> {
    let key = match &request.previous_projection_key {
        None => 1,
        Some(prior) if *prior == request.target_projection_key => 2,
        Some(_) => 3,
    };
    let reason = match request.replay_reason {
        ProjectionReplayReasonV1::InitialProjection => 1,
        ProjectionReplayReasonV1::ProjectionProfileChange => 2,
        ProjectionReplayReasonV1::SourceEdit
        | ProjectionReplayReasonV1::FullRebuildIncompatible
        | ProjectionReplayReasonV1::QuarantinedCorruption
        | ProjectionReplayReasonV1::VerificationReplay => 3,
    };
    // SAFETY: the export takes and returns scalars. The trap status belongs
    // to this thread's completed call.
    let (status, trap) = unsafe {
        let status = td_projection_replay(
            boundary == ReplayBoundary::Publication,
            key,
            reason,
            request.changes.reused_count,
            request.changes.deleted.len(),
        );
        (status, blood_last_trap_code())
    };
    let contract = |message: &str| Err(ReceiptError::Contract(message.to_owned()));
    match status {
        1 if trap == 0 => Ok(()),
        2 => {
            contract("a request without a prior projection key requires initial_projection replay")
        }
        3 => contract("a projection-key change requires projection_profile_change replay"),
        4 => contract(
            "projection profile change must arrive pre-expanded without a reused complement",
        ),
        5 => Err(ReceiptError::ProjectionKeyReplayRequiresAppliedWork),
        _ => Err(refused("replay", status, trap)),
    }
}

/// Rows lent to one synchronous export. Replay has no receipts to lend.
struct Rows<'a> {
    request: &'a ProjectionBatchRequestV1,
    receipts: &'a [CodeChunkProjectionReceiptV1],
}

impl Rows<'_> {
    fn change(&self, partition: u32, ordinal: usize) -> Option<&ChangedCodeChunkV1> {
        match partition {
            UPSERTED => self.request.changes.added_or_changed.get(ordinal),
            DELETED => self.request.changes.deleted.get(ordinal),
            _ => None,
        }
    }
}

unsafe extern "C" fn compare_chunks(
    context: usize,
    relation: u32,
    left: usize,
    right: usize,
) -> u32 {
    // SAFETY: the export borrows this context until it returns.
    let rows = unsafe { &*(context as *const Rows<'_>) };
    let receipt = |ordinal: usize| rows.receipts.get(ordinal).map(|row| &row.chunk_id);
    let change = |partition, ordinal| rows.change(partition, ordinal).map(|row| &row.chunk_id);
    let pair = match relation {
        UPSERTED | DELETED => (change(relation, left), receipt(right)),
        3 => (change(UPSERTED, left), change(DELETED, right)),
        4 => (receipt(left), receipt(right)),
        _ => return 0,
    };
    let (Some(left), Some(right)) = pair else {
        return 0;
    };
    match left.cmp(right) {
        Ordering::Less => 1,
        Ordering::Greater => 2,
        Ordering::Equal => 3,
    }
}

unsafe extern "C" fn read_change(context: usize, partition: u32, ordinal: usize) -> u32 {
    // SAFETY: the export borrows this context until it returns.
    let rows = unsafe { &*(context as *const Rows<'_>) };
    rows.change(partition, ordinal).map_or(0, |change| {
        1 | u32::from(change.prior_digest.is_some()) << 1
            | u32::from(change.current_digest.is_some()) << 2
    })
}

unsafe extern "C" fn read_identity(context: usize, ordinal: usize) -> u32 {
    // SAFETY: the export borrows this context until it returns.
    let rows = unsafe { &*(context as *const Rows<'_>) };
    let request = rows.request;
    rows.receipts.get(ordinal).map_or(0, |receipt| {
        let key = receipt.projection_key == request.target_projection_key;
        let watermark = receipt.request_digest == request.request_digest
            && receipt.prior_generation == request.changes.from_generation
            && receipt.source_generation == request.changes.to_generation
            && receipt.source_manifest_digest == request.changes.manifest_digest;
        1 | u32::from(key) << 1 | u32::from(watermark) << 2
    })
}

unsafe extern "C" fn read_row(
    context: usize,
    ordinal: usize,
    partition: u32,
    change: usize,
) -> u32 {
    // SAFETY: the export borrows this context until it returns.
    let rows = unsafe { &*(context as *const Rows<'_>) };
    let (Some(receipt), Some(change)) =
        (rows.receipts.get(ordinal), rows.change(partition, change))
    else {
        return 0;
    };
    let digests = receipt.prior_chunk_digest == change.prior_digest
        && receipt.current_chunk_digest == change.current_digest;
    let operation: u32 = match receipt.operation {
        ProjectionOperationV1::Added => 1,
        ProjectionOperationV1::Updated => 2,
        ProjectionOperationV1::Deleted => 3,
        ProjectionOperationV1::Reused => 4,
    };
    let outcome: u32 = match receipt.outcome {
        ProjectionOutcomeV1::Applied => 1,
        ProjectionOutcomeV1::Reused => 2,
        ProjectionOutcomeV1::Skipped { .. } => 3,
        ProjectionOutcomeV1::Failed { .. } => 4,
    };
    1 | u32::from(digests) << 1
        | u32::from(receipt.output_digest.is_some()) << 2
        | operation << 4
        | outcome << 8
}

/// Verify every row against a request that passed `validate_request`.
pub(super) fn verify_rows(
    request: &ProjectionBatchRequestV1,
    receipts: &[CodeChunkProjectionReceiptV1],
) -> Result<(), ReceiptError> {
    let rows = Rows { request, receipts };
    let mut fault = [0u64; 2];
    // SAFETY: the callbacks read `rows` during this synchronous call, and
    // Blood writes both words of `fault`. Nothing is retained.
    let (status, trap) = unsafe {
        let status = td_verify_receipts(
            receipts.len(),
            request.changes.added_or_changed.len(),
            request.changes.deleted.len(),
            std::ptr::from_ref(&rows) as usize,
            compare_chunks as *const () as usize,
            read_change as *const () as usize,
            read_identity as *const () as usize,
            read_row as *const () as usize,
            fault.as_mut_ptr(),
            fault.len(),
        );
        (status, blood_last_trap_code())
    };
    if trap != 0 {
        return Err(refused("receipt verification", status, trap));
    }
    if status == 1 {
        return Ok(());
    }
    let [partition, ordinal] = fault;
    let chunk_id = usize::try_from(ordinal).ok().and_then(|ordinal| {
        if status == 7 {
            let partition = u32::try_from(partition).ok()?;
            rows.change(partition, ordinal).map(|row| &row.chunk_id)
        } else {
            receipts.get(ordinal).map(|row| &row.chunk_id)
        }
    });
    let Some(chunk_id) = chunk_id.cloned() else {
        return Err(refused("receipt verification", status, trap));
    };
    Err(match status {
        2 => ReceiptError::DuplicateChunkReceipt(chunk_id),
        3 => ReceiptError::NonCanonicalReceiptOrder,
        4 => ReceiptError::WrongProjectionKey,
        5 => ReceiptError::CrossGenerationReceipt(chunk_id),
        6 => ReceiptError::ExtraChunkReceipt(chunk_id),
        7 => ReceiptError::MissingChunkReceipt(chunk_id),
        8 => ReceiptError::InconsistentOperation(chunk_id),
        _ => refused("receipt verification", status, trap),
    })
}

struct Sink<'a, Q: SerializeSeq> {
    rows: &'a Rows<'a>,
    sequence: Q,
    failure: Option<Q::Error>,
}

unsafe extern "C" fn write_receipt<Q: SerializeSeq>(
    context: usize,
    partition: u32,
    ordinal: usize,
    operation: u32,
) -> u32 {
    // SAFETY: replay_rows lends this sink exclusively, and Blood makes one
    // callback at a time.
    let sink = unsafe { &mut *(context as *mut Sink<'_, Q>) };
    let written = catch_unwind(AssertUnwindSafe(|| {
        let operation = match operation {
            1 => ProjectionOperationV1::Added,
            2 => ProjectionOperationV1::Updated,
            3 => ProjectionOperationV1::Deleted,
            _ => return false,
        };
        let Some(change) = sink.rows.change(partition, ordinal) else {
            return false;
        };
        // One receipt is live at a time.
        let receipt = applied_receipt(sink.rows.request, change, operation);
        match sink.sequence.serialize_element(&receipt) {
            Ok(()) => true,
            Err(error) => {
                sink.failure = Some(error);
                false
            }
        }
    }));
    u32::from(matches!(written, Ok(true)))
}

/// Serialize the applied receipt of every change in canonical chunk order.
pub(crate) fn replay_rows<S: Serializer>(
    request: &ProjectionBatchRequestV1,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let upserts = request.changes.added_or_changed.len();
    let removals = request.changes.deleted.len();
    let rows = Rows {
        request,
        receipts: &[],
    };
    let mut sink = Sink {
        rows: &rows,
        sequence: serializer.serialize_seq(Some(upserts + removals))?,
        failure: None,
    };
    // SAFETY: Blood reads `rows` and lends the sink back to one callback at a
    // time during this synchronous call. It retains neither.
    let (status, trap) = unsafe {
        let status = td_replay_changed_chunks(
            upserts,
            removals,
            std::ptr::from_ref(&rows) as usize,
            compare_chunks as *const () as usize,
            read_change as *const () as usize,
            std::ptr::from_mut(&mut sink) as usize,
            write_receipt::<S::SerializeSeq> as *const () as usize,
        );
        (status, blood_last_trap_code())
    };
    if let Some(error) = sink.failure {
        return Err(error);
    }
    if status != 1 || trap != 0 {
        return Err(S::Error::custom(refused("receipt replay", status, trap)));
    }
    sink.sequence.end()
}
