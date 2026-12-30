//! Blood decides replay rules, chunk order and each row's operation. Rust
//! lends the changes by ordinal and serializes the typed receipts.

use std::cmp::Ordering;
use std::panic::{AssertUnwindSafe, catch_unwind};

use serde::ser::{Error as _, SerializeSeq, Serializer};
use tracedecay_domain::{
    ChangedCodeChunkSetV1, ChangedCodeChunkV1, CodeChunkProjectionReceiptV1,
    ProjectionBatchRequestV1, ProjectionOperationV1, ProjectionOutcomeV1, ProjectionReplayReasonV1,
};

use super::ProjectionReceiptErrorV1 as ReceiptError;

unsafe extern "C" {
    fn td_projection_replay(key: u32, reason: u32, reused: u64, deleted: usize) -> u32;
    fn td_replay_changed_chunks(
        upserts: usize,
        removals: usize,
        context: usize,
        compare: usize,
        change: usize,
        sink: usize,
        emit: usize,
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
pub(super) fn check_replay(request: &ProjectionBatchRequestV1) -> Result<(), ReceiptError> {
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

pub(crate) fn change_at(
    changes: &ChangedCodeChunkSetV1,
    partition: u32,
    ordinal: usize,
) -> Option<&ChangedCodeChunkV1> {
    match partition {
        UPSERTED => changes.added_or_changed.get(ordinal),
        DELETED => changes.deleted.get(ordinal),
        _ => None,
    }
}

pub(crate) unsafe extern "C" fn compare_chunks(
    context: usize,
    upserted: usize,
    removed: usize,
) -> u32 {
    // SAFETY: the export borrows these changes until it returns.
    let changes = unsafe { &*(context as *const ChangedCodeChunkSetV1) };
    let (Some(upserted), Some(removed)) = (
        change_at(changes, UPSERTED, upserted),
        change_at(changes, DELETED, removed),
    ) else {
        return 0;
    };
    match upserted.chunk_id.cmp(&removed.chunk_id) {
        Ordering::Less => 1,
        Ordering::Greater => 2,
        Ordering::Equal => 3,
    }
}

pub(crate) unsafe extern "C" fn read_change(context: usize, partition: u32, ordinal: usize) -> u32 {
    // SAFETY: the export borrows these changes until it returns.
    let changes = unsafe { &*(context as *const ChangedCodeChunkSetV1) };
    change_at(changes, partition, ordinal).map_or(0, |change| {
        1 | u32::from(change.prior_digest.is_some()) << 1
            | u32::from(change.current_digest.is_some()) << 2
    })
}

fn applied_receipt(
    request: &ProjectionBatchRequestV1,
    change: &ChangedCodeChunkV1,
    operation: ProjectionOperationV1,
) -> CodeChunkProjectionReceiptV1 {
    CodeChunkProjectionReceiptV1 {
        projection_key: request.target_projection_key.clone(),
        request_digest: request.request_digest.clone(),
        prior_generation: request.changes.from_generation.clone(),
        source_generation: request.changes.to_generation.clone(),
        source_manifest_digest: request.changes.manifest_digest.clone(),
        chunk_id: change.chunk_id.clone(),
        prior_chunk_digest: change.prior_digest.clone(),
        current_chunk_digest: change.current_digest.clone(),
        operation,
        outcome: ProjectionOutcomeV1::Applied,
        output_digest: change.current_digest.clone(),
    }
}

struct Sink<'a, Q: SerializeSeq> {
    request: &'a ProjectionBatchRequestV1,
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
        let Some(change) = change_at(&sink.request.changes, partition, ordinal) else {
            return false;
        };
        // One receipt is live at a time.
        let receipt = applied_receipt(sink.request, change, operation);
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
    let mut sink = Sink {
        request,
        sequence: serializer.serialize_seq(Some(upserts + removals))?,
        failure: None,
    };
    // SAFETY: Blood reads `request` and lends the sink back to one callback at
    // a time during this synchronous call. It retains neither.
    let (status, trap) = unsafe {
        let status = td_replay_changed_chunks(
            upserts,
            removals,
            std::ptr::from_ref(&request.changes) as usize,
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
