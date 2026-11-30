use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use rusqlite::Connection;

use super::*;
use crate::test_support::{binding, metadata, scope};

fn commit(
    transaction: &rusqlite::Transaction<'_>,
    metadata: &tracedecay_store::StoreOperationMetadataV1,
) -> tracedecay_store::StoreCommitReceiptV1 {
    match record_commit(transaction, metadata, &scope(metadata)).unwrap() {
        LedgerDisposition::Committed(receipt) => receipt,
        disposition => panic!("expected commit, got {disposition:?}"),
    }
}

#[test]
fn ledger_records_share_the_callers_transaction_boundary() {
    let mut connection = Connection::open_in_memory().unwrap();
    let metadata = metadata("operation.rollback", "key.rollback", 'a');
    let binding = binding(&metadata);
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    transaction
        .execute_batch("CREATE TABLE domain_marker (value INTEGER NOT NULL)")
        .unwrap();
    transaction
        .execute("INSERT INTO domain_marker(value) VALUES (1)", [])
        .unwrap();
    assert!(matches!(
        record_commit(&transaction, &metadata, &scope(&metadata)).unwrap(),
        LedgerDisposition::Committed(_)
    ));
    transaction.rollback().unwrap();

    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    let marker_exists: i64 = transaction
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'domain_marker'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(marker_exists, 0);
    assert!(current_watermark(&transaction, &binding).unwrap().is_none());
    assert!(
        lookup_receipt(&transaction, &binding, &metadata.idempotency)
            .unwrap()
            .is_none()
    );
}

#[test]
fn commit_uses_one_replay_and_conflict_disposition() {
    let mut connection = Connection::open_in_memory().unwrap();
    let original = metadata("operation.original", "key.replay", 'a');
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    let receipt = commit(&transaction, &original);
    transaction.commit().unwrap();

    let replay = metadata("operation.replay", "key.replay", 'a');
    let conflict = metadata("operation.conflict", "key.replay", 'b');
    let transaction = connection.transaction().unwrap();
    assert!(matches!(
        record_commit(&transaction, &replay, &scope(&replay)).unwrap(),
        LedgerDisposition::Replay(found) if found == receipt
    ));
    assert!(matches!(
        record_commit(&transaction, &conflict, &scope(&conflict)).unwrap(),
        LedgerDisposition::Conflict(found) if found == receipt
    ));
}

#[test]
fn malformed_canonical_json_fails_closed() {
    let mut connection = Connection::open_in_memory().unwrap();
    let metadata = metadata("operation.corrupt", "key.corrupt", 'a');
    let binding = binding(&metadata);
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    commit(&transaction, &metadata);
    transaction.commit().unwrap();
    connection
        .execute(
            "UPDATE td_runtime_writer_idempotency_v2 SET transaction_id = ''",
            [],
        )
        .unwrap();

    let transaction = connection.transaction().unwrap();
    assert!(matches!(
        lookup_receipt(&transaction, &binding, &metadata.idempotency),
        Err(LedgerError::Corrupt { .. })
    ));
}

fn at_authority(
    operation_id: &str,
    key: &str,
    digest_byte: char,
    incarnation: u64,
    authority_epoch: u64,
) -> tracedecay_store::StoreOperationMetadataV1 {
    let mut metadata = metadata(operation_id, key, digest_byte);
    metadata.incarnation = serde_json::from_value(serde_json::json!(incarnation)).unwrap();
    metadata.authority_epoch = serde_json::from_value(serde_json::json!(authority_epoch)).unwrap();
    metadata
}

fn idempotency_rows(transaction: &rusqlite::Transaction<'_>) -> Vec<(i64, i64)> {
    transaction
        .prepare(
            "SELECT incarnation, authority_epoch FROM td_runtime_writer_idempotency_v2
             ORDER BY incarnation, authority_epoch",
        )
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

/// Advancing the authority epoch retires the records that no admissible
/// submission can match again, and leaves every still-reachable record alone.
#[test]
fn advancing_authority_prunes_only_the_superseded_records() {
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    for (index, key) in ["key.one", "key.two", "key.three"].iter().enumerate() {
        let metadata = at_authority(&format!("operation.epoch7.{index}"), key, 'a', 1, 7);
        commit(&transaction, &metadata);
    }
    // A second incarnation still sitting at epoch 7 must survive incarnation 1
    // advancing: supersession is per incarnation, not per shard.
    let other = at_authority("operation.other", "key.other", 'a', 2, 7);
    commit(&transaction, &other);
    assert_eq!(
        idempotency_rows(&transaction),
        vec![(1, 7), (1, 7), (1, 7), (2, 7)],
        "four records are reachable before any authority advance"
    );

    let advanced = at_authority("operation.epoch8", "key.four", 'a', 1, 8);
    commit(&transaction, &advanced);

    assert_eq!(
        idempotency_rows(&transaction),
        vec![(1, 8), (2, 7)],
        "the three superseded epoch-7 records for incarnation 1 are gone, the \
         new epoch-8 record and the untouched incarnation-2 record remain"
    );
}

/// The safety property that bounds the whole retention rule: a submission whose
/// idempotency record was pruned must still not be able to commit a second
/// time. It fails closed on stale authority instead of being admitted as new.
#[test]
fn a_pruned_record_fails_closed_rather_than_admitting_a_duplicate() {
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    let original = at_authority("operation.original", "key.duplicate", 'a', 1, 7);
    let receipt = commit(&transaction, &original);

    let advanced = at_authority("operation.advance", "key.advance", 'a', 1, 8);
    commit(&transaction, &advanced);
    assert_eq!(
        idempotency_rows(&transaction),
        vec![(1, 8)],
        "the epoch-7 record backing the original receipt has been pruned"
    );

    // The exact same submission arrives again under its now-revoked authority.
    let duplicate = record_commit(&transaction, &original, &scope(&original));
    assert!(
        matches!(
            duplicate,
            Err(LedgerError::StaleAuthority {
                persisted,
                requested,
            }) if persisted == advanced.authority_epoch
                && requested == original.authority_epoch
        ),
        "a resubmission under superseded authority must be refused, got {duplicate:?}"
    );
    assert_eq!(
        idempotency_rows(&transaction),
        vec![(1, 8)],
        "the refused duplicate wrote no ledger record"
    );
    assert_eq!(
        current_watermark(&transaction, &binding(&advanced))
            .unwrap()
            .unwrap()
            .commit_sequence
            .0,
        receipt.commit_sequence.0 + 1,
        "the refused duplicate did not advance the commit sequence"
    );
}

/// Without an authority advance the ledger must retain everything: a replay has
/// to keep returning the original receipt.
#[test]
fn records_are_retained_while_their_authority_still_stands() {
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    let original = at_authority("operation.stable", "key.stable", 'a', 1, 7);
    let receipt = commit(&transaction, &original);
    for index in 0..3 {
        let next = at_authority(&format!("operation.more.{index}"), "key.more", 'a', 1, 7);
        let _ = record_commit(&transaction, &next, &scope(&next)).unwrap();
    }
    assert_eq!(
        idempotency_rows(&transaction).len(),
        2,
        "the distinct keys are retained at the standing epoch"
    );
    assert!(
        matches!(
            record_commit(&transaction, &original, &scope(&original)).unwrap(),
            LedgerDisposition::Replay(found) if found == receipt
        ),
        "a replay under standing authority still returns the original receipt"
    );
}

/// Authority rotation can discover an arbitrarily large legacy backlog. The
/// foreground commit that discovers it must remove at most one bounded batch,
/// so the epoch advance commits on its own terms instead of dragging the whole
/// backlog into the user mutation's writer transaction.
#[test]
fn one_foreground_commit_prunes_at_most_one_bounded_batch() {
    let batch = usize::try_from(prune::MAX_PRUNED_ROWS_PER_COMMIT).unwrap();
    let seeded = batch + 2;
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    for index in 0..seeded {
        let metadata = at_authority(
            &format!("operation.bounded.{index}"),
            &format!("key.bounded.{index}"),
            'a',
            1,
            7,
        );
        commit(&transaction, &metadata);
    }

    let advanced = at_authority(
        "operation.bounded.advance",
        "key.bounded.advance",
        'b',
        1,
        8,
    );
    commit(&transaction, &advanced);

    let rows = idempotency_rows(&transaction);
    assert_eq!(
        rows.iter().filter(|(_, epoch)| *epoch == 7).count(),
        seeded - batch,
        "one foreground commit removes at most one bounded batch of superseded \
         records, never the whole backlog"
    );
    assert_eq!(
        rows.iter().filter(|(_, epoch)| *epoch == 8).count(),
        1,
        "the authority-advancing commit still records its own receipt"
    );
}

/// A bounded pass leaves a backlog, so cleanup cannot be tied to the transition
/// commit alone. Later commits at the standing epoch must keep draining it, or
/// the retention rule never converges.
#[test]
fn later_commits_drain_the_remaining_superseded_backlog() {
    let batch = usize::try_from(prune::MAX_PRUNED_ROWS_PER_COMMIT).unwrap();
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    for index in 0..batch + 1 {
        let metadata = at_authority(
            &format!("operation.converge.{index}"),
            &format!("key.converge.{index}"),
            'a',
            1,
            7,
        );
        commit(&transaction, &metadata);
    }

    let advanced = at_authority(
        "operation.converge.advance",
        "key.converge.advance",
        'b',
        1,
        8,
    );
    commit(&transaction, &advanced);
    assert_eq!(
        idempotency_rows(&transaction)
            .iter()
            .filter(|(_, epoch)| *epoch == 7)
            .count(),
        1,
        "the bounded transition pass leaves the remainder of the backlog"
    );

    let follow_up = at_authority(
        "operation.converge.follow-up",
        "key.converge.follow-up",
        'c',
        1,
        8,
    );
    commit(&transaction, &follow_up);

    let rows = idempotency_rows(&transaction);
    assert_eq!(
        rows.iter().filter(|(_, epoch)| *epoch == 7).count(),
        0,
        "a later commit at the standing epoch continues draining the backlog"
    );
    assert_eq!(
        rows.iter().filter(|(_, epoch)| *epoch == 8).count(),
        2,
        "both current-epoch commits remain replayable"
    );
}

/// Only the incarnation whose checkpoint this commit decoded and validated may
/// have its records retired. A neighbouring incarnation whose checkpoint row is
/// inconsistent must never have its receipts deleted on the strength of that
/// row's raw scalar: losing a receipt silently re-admits a duplicate write.
#[test]
fn a_corrupt_neighbouring_checkpoint_cannot_retire_its_receipts() {
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    let neighbour = at_authority("operation.neighbour", "key.neighbour", 'a', 2, 7);
    let neighbour_binding = binding(&neighbour);
    commit(&transaction, &neighbour);
    let seed = at_authority("operation.seed", "key.seed", 'a', 1, 7);
    commit(&transaction, &seed);

    // Incarnation 2's checkpoint scalar now claims epoch 999 while its
    // watermark and receipt still encode 7. Loading that checkpoint fails
    // closed, so nothing may act on the raw scalar either.
    transaction
        .execute(
            "UPDATE td_runtime_writer_checkpoint_v1 SET authority_epoch = 999
             WHERE incarnation = 2",
            [],
        )
        .unwrap();
    assert!(
        matches!(
            current_watermark(&transaction, &neighbour_binding),
            Err(LedgerError::Corrupt { .. })
        ),
        "the neighbouring checkpoint is corrupt and fails closed when loaded"
    );

    // A completely unrelated, fully validated transition on incarnation 1.
    let advanced = at_authority("operation.unrelated", "key.unrelated", 'a', 1, 8);
    commit(&transaction, &advanced);

    assert!(
        idempotency_rows(&transaction).contains(&(2, 7)),
        "an unvalidated neighbouring checkpoint must not authorise deleting \
         that incarnation's receipts"
    );
}

fn admitted(
    mut metadata: tracedecay_store::StoreOperationMetadataV1,
    at_micros: i64,
) -> tracedecay_store::StoreOperationMetadataV1 {
    metadata.admitted_at = tracedecay_domain::UtcMicros(at_micros);
    metadata
}

/// Each daemon restart is a new incarnation, and no lookup by the new one can
/// match the old one's records. Once the old incarnation has been quiet on the
/// shard for longer than the retirement window, a commit retires its records.
#[test]
fn a_restarted_daemon_retires_the_previous_incarnations_records_after_a_quiet_week() {
    let week = prune::RETIRED_INCARNATION_QUIET_MICROS;
    let start = 1_000_000;
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    for index in 0..3 {
        let previous = at_authority(
            &format!("operation.old.{index}"),
            &format!("key.old.{index}"),
            'a',
            1,
            7,
        );
        commit(&transaction, &admitted(previous, start));
    }
    let restarted = at_authority("operation.new.0", "key.new.0", 'a', 2, 7);
    commit(&transaction, &admitted(restarted, start + week));
    assert_eq!(
        idempotency_rows(&transaction),
        vec![(1, 7), (1, 7), (1, 7), (2, 7)],
        "an incarnation quiet for exactly the window keeps its records"
    );

    let later = at_authority("operation.new.1", "key.new.1", 'a', 2, 7);
    commit(&transaction, &admitted(later, start + week + 1));
    assert_eq!(
        idempotency_rows(&transaction),
        vec![(2, 7), (2, 7)],
        "the previous incarnation's records are retired and the committing \
         incarnation keeps its own"
    );
}

/// A restarted daemon can inherit an arbitrarily large ledger from a retired
/// incarnation. Each commit must still retire at most one bounded batch, and
/// later commits must drain the rest, so the retirement never monopolises the
/// writer transaction that discovered it.
#[test]
fn a_retired_incarnation_backlog_drains_one_bounded_batch_per_commit() {
    let week = prune::RETIRED_INCARNATION_QUIET_MICROS;
    let batch = usize::try_from(prune::MAX_PRUNED_ROWS_PER_COMMIT).unwrap();
    let seeded = 2 * batch + 3;
    let start = 1_000_000;
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    for index in 0..seeded {
        let previous = at_authority(
            &format!("operation.retired.{index}"),
            &format!("key.retired.{index}"),
            'a',
            1,
            7,
        );
        commit(&transaction, &admitted(previous, start));
    }
    let retired_left = |rows: &[(i64, i64)]| {
        rows.iter()
            .filter(|(incarnation, _)| *incarnation == 1)
            .count()
    };
    let restarted = at_authority("operation.restart.0", "key.restart.0", 'a', 2, 7);
    commit(&transaction, &admitted(restarted, start + week + 1));
    assert_eq!(
        retired_left(&idempotency_rows(&transaction)),
        seeded - batch,
        "one commit retires at most one bounded batch, never the whole backlog"
    );

    let next = at_authority("operation.restart.1", "key.restart.1", 'a', 2, 7);
    commit(&transaction, &admitted(next, start + week + 2));
    assert_eq!(
        retired_left(&idempotency_rows(&transaction)),
        seeded - 2 * batch,
        "the next commit retires one more bounded batch"
    );

    let last = at_authority("operation.restart.2", "key.restart.2", 'a', 2, 7);
    commit(&transaction, &admitted(last, start + week + 3));
    let rows = idempotency_rows(&transaction);
    assert_eq!(
        retired_left(&rows),
        0,
        "later commits drain the remaining backlog"
    );
    assert_eq!(
        rows.iter()
            .filter(|(incarnation, _)| *incarnation == 2)
            .count(),
        3,
        "the live incarnation keeps every one of its receipts"
    );
}

/// A daemon that runs for longer than the retirement window keeps replaying
/// its own receipts: age alone never retires the live incarnation's records.
#[test]
fn the_live_incarnation_keeps_replaying_its_own_receipts_past_the_window() {
    let week = prune::RETIRED_INCARNATION_QUIET_MICROS;
    let mut connection = Connection::open_in_memory().unwrap();
    let transaction = connection.transaction().unwrap();
    initialize_schema(&transaction).unwrap();
    let original = admitted(
        at_authority("operation.first", "key.first", 'a', 1, 7),
        1_000_000,
    );
    let receipt = commit(&transaction, &original);
    let later = at_authority("operation.later", "key.later", 'a', 1, 7);
    commit(&transaction, &admitted(later, 1_000_000 + 2 * week));

    assert!(
        matches!(
            record_commit(&transaction, &original, &scope(&original)).unwrap(),
            LedgerDisposition::Replay(found) if found == receipt
        ),
        "a two-week-old receipt of the live incarnation still replays"
    );
}

/// The retired-incarnation prune runs inside every foreground commit, so its
/// cost must follow the checkpoint table and never the size of the shard
/// ledger. Left as a plain join, SQLite made the ledger the outer loop and
/// visited every record of the shard on each commit, even with nothing left
/// to retire. VDBE steps are counted so the bound does not depend on
/// wall-clock speed.
#[test]
fn a_commit_with_nothing_to_retire_does_not_walk_the_shard_ledger() {
    fn commit_steps_with_live_records(live_records: usize) -> usize {
        let week = prune::RETIRED_INCARNATION_QUIET_MICROS;
        let start = 1_000_000;
        let mut connection = Connection::open_in_memory().unwrap();
        let steps = Arc::new(AtomicUsize::new(0));
        let observed = Arc::clone(&steps);
        connection
            .progress_handler(
                1,
                Some(move || {
                    observed.fetch_add(1, Ordering::Relaxed);
                    false
                }),
            )
            .unwrap();
        let transaction = connection.transaction().unwrap();
        initialize_schema(&transaction).unwrap();
        // Incarnation 1 is past the quiet window and has no record left, so
        // its checkpoint row keeps naming a candidate that finds nothing.
        commit(
            &transaction,
            &admitted(at_authority("operation.old", "key.old", 'a', 1, 7), start),
        );
        commit(
            &transaction,
            &admitted(
                at_authority("operation.new.0", "key.new.0", 'a', 2, 7),
                start + week + 1,
            ),
        );
        assert_eq!(idempotency_rows(&transaction), vec![(2, 7)]);
        transaction
            .execute(
                "WITH RECURSIVE seeded(x) AS (
                     SELECT 1 UNION ALL SELECT x + 1 FROM seeded WHERE x < ?1
                 )
                 INSERT INTO td_runtime_writer_idempotency_v2 (
                     shard_json, incarnation, authority_epoch, idempotency_key,
                     request_digest, operation_id, transaction_id, commit_sequence,
                     durability_json, priority_json, opened_at_micros, committed_at_micros
                 )
                 SELECT shard_json, incarnation, authority_epoch, 'key.live.' || seeded.x,
                        request_digest, operation_id, transaction_id,
                        commit_sequence + seeded.x, durability_json, priority_json,
                        opened_at_micros, committed_at_micros
                 FROM td_runtime_writer_idempotency_v2, seeded
                 WHERE idempotency_key = 'key.new.0'",
                [i64::try_from(live_records.saturating_sub(1)).unwrap()],
            )
            .unwrap();

        let before = steps.load(Ordering::Relaxed);
        commit(
            &transaction,
            &admitted(
                at_authority("operation.new.1", "key.new.1", 'a', 2, 7),
                start + week + 2,
            ),
        );
        let after = steps.load(Ordering::Relaxed);
        transaction.rollback().unwrap();
        after - before
    }

    let small = commit_steps_with_live_records(16);
    let large = commit_steps_with_live_records(8_192);
    assert!(
        large <= small + 256,
        "a commit's prune scaled with the live ledger: {small} VDBE steps at 16 records, {large} at 8192"
    );
}
