use std::fs;
#[cfg(unix)]
use std::os::unix::fs::symlink;

use rusqlite::Connection;
use serde::Deserialize;
use serde_json::json;
use tracedecay_domain::{
    CanonicalObservationEnvelopeV1, CanonicalObservationFactV1, CanonicalWorkflowEvidenceKindV1,
    ObservationScopeV1,
};
use tracedecay_store::ParseOffset;

use crate::admission::{HostAdmission, test_support::MemoryHostAdmission};
use crate::observation::ObservationCancellation;
use crate::runtime::source::{TranscriptIngestError, spin_until_jsonl_change_settled};

use super::{OpenCodeSource, capture_opencode_observations};

fn fixture() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
    let temp = tempfile::TempDir::new().unwrap();
    let project = temp.path().join("project");
    let other = temp.path().join("other");
    let database = temp.path().join("isolated-opencode.db");
    let connection = Connection::open(&database).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE session (
                id TEXT PRIMARY KEY,
                parent_id TEXT,
                directory TEXT NOT NULL
             );
             CREATE TABLE message (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                data BLOB NOT NULL
             );
             CREATE INDEX message_session_time_created_id_idx
                ON message(session_id, time_created, id);
             CREATE TABLE part (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                data BLOB NOT NULL
             );
             CREATE INDEX part_message_id_id_idx ON part(message_id, id);",
        )
        .unwrap();
    for (session, directory) in [("ses_project", &project), ("ses_other", &other)] {
        connection
            .execute(
                "INSERT INTO session(id, directory) VALUES (?1, ?2)",
                rusqlite::params![session, directory.to_string_lossy()],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO message(id, session_id, time_created, data)
                 VALUES (?1, ?2, 1, ?3)",
                rusqlite::params![
                    format!("msg_{session}"),
                    session,
                    json!({"role": "user", "time": {"created": 1}}).to_string()
                ],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO part(id, message_id, session_id, data)
                 VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![
                    format!("part_{session}"),
                    format!("msg_{session}"),
                    session,
                    json!({"type": "text", "text": format!("secret-{session}")}).to_string()
                ],
            )
            .unwrap();
    }
    drop(connection);
    (temp, project, database)
}

fn settle_database_family(database: &std::path::Path) -> bool {
    let mut settled = spin_until_jsonl_change_settled(database);
    let wal = database.with_extension("db-wal");
    if wal.exists() {
        settled &= spin_until_jsonl_change_settled(&wal);
    }
    settled && tracedecay_private_fs::RewriteWitness::NATIVE.proves_unchanged_bytes()
}

/// Length and change time of the family members the settled witness hashes,
/// stat without opening them. A missing member is `None`.
#[derive(Debug, PartialEq, Eq)]
struct FamilyStamp {
    database: Option<(u64, Option<i128>)>,
    wal: Option<(u64, Option<i128>)>,
}

fn family_stamp(database: &std::path::Path) -> FamilyStamp {
    let member = |path: &std::path::Path| {
        let metadata = fs::symlink_metadata(path).ok()?;
        Some((
            metadata.len(),
            tracedecay_private_fs::RewriteWitness::NATIVE.change_time_nanos(&metadata),
        ))
    };
    FamilyStamp {
        database: member(database),
        wal: member(&database.with_extension("db-wal")),
    }
}

/// What a capture pass left behind: file metadata plus the durable frontiers
/// that decide whether the next pass rescans.
#[derive(Debug)]
struct PassState {
    family: FamilyStamp,
    generation: ParseOffset,
    rewrite: ParseOffset,
}

async fn stored_frontier(admission: &MemoryHostAdmission, key: &str) -> ParseOffset {
    admission
        .get_parse_offset(&ObservationScopeV1::Profile, key)
        .await
        .unwrap()
        .unwrap()
}

async fn pass_state(admission: &MemoryHostAdmission, database: &std::path::Path) -> PassState {
    PassState {
        family: family_stamp(database),
        generation: stored_frontier(
            admission,
            crate::runtime::hosts::opencode_frontier::GENERATION_KEY,
        )
        .await,
        rewrite: stored_frontier(
            admission,
            crate::runtime::hosts::opencode_frontier::REWRITE_KEY,
        )
        .await,
    }
}

/// Names which input to the unchanged pass's rescan decision differed: file
/// metadata moved by a read, a generation never published, or a generation
/// republished with different family or scope membership.
fn extra_capture_cause(
    settled: &FamilyStamp,
    updated: &PassState,
    unchanged: &PassState,
) -> &'static str {
    if updated.family != *settled || unchanged.family != updated.family {
        "a read moved database or WAL length or change time"
    } else if updated.generation.byte_offset == 0 {
        "the updated pass published no settled generation"
    } else if unchanged.generation.byte_offset == 0 {
        "the unchanged pass could not settle its sample"
    } else if unchanged.generation != updated.generation || unchanged.rewrite != updated.rewrite {
        "the unchanged pass settled a different generation (scope membership or frontier)"
    } else {
        "metadata and frontiers match; the rescan is unexplained by either"
    }
}

#[test]
fn message_page_preserves_native_ordinals_without_recounting_each_prefix() {
    let (_temp, _project, database) = fixture();
    let connection = Connection::open(database).unwrap();
    connection
        .execute_batch(
            "WITH RECURSIVE seq(i) AS (
             SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < 8192
         )
         INSERT INTO message(id, session_id, time_created, data)
         SELECT 'native-' || i, CASE i % 5 WHEN 0 THEN 'ses_other' ELSE 'ses_project' END,
                8192 - i, '{}'
         FROM seq;
         DELETE FROM message WHERE rowid % 31 = 0;",
        )
        .unwrap();
    let mut reference = connection
        .prepare(
            "SELECT m.rowid, (
             SELECT COUNT(*) - 1 FROM message older
             WHERE older.session_id = m.session_id AND older.rowid <= m.rowid
         )
         FROM message m JOIN session s ON s.id = m.session_id
         WHERE m.rowid > ?1 ORDER BY m.rowid LIMIT ?2",
        )
        .unwrap();
    let mut actual = connection.prepare(super::MESSAGE_REFERENCE_PAGE).unwrap();
    let limit = i64::try_from(super::MAX_MESSAGES_PER_PAGE).unwrap();
    for start in [0_i64, 3_001, 8_000, 8_185] {
        let expected = reference
            .query_map([start, limit], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        let observed = actual
            .query_map([super::MAX_ID_BYTES, start, limit], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(8)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert!(!observed.is_empty());
        assert_eq!(observed, expected);
        let baseline = reference.reset_status(rusqlite::StatementStatus::VmStep);
        let page = actual.reset_status(rusqlite::StatementStatus::VmStep);
        println!(
            "OpenCode after_rowid={start} rows={} reference_vm={baseline} page_vm={page}",
            observed.len()
        );
        if start >= 3_001 && observed.len() == super::MAX_MESSAGES_PER_PAGE {
            assert!(
                page > 0 && page < baseline / 4,
                "reference={baseline} page={page}"
            );
        }
    }
}

#[tokio::test]
async fn steady_state_restart_keeps_high_water_without_per_row_durability_reads() {
    let (_temp, project, database) = fixture();
    let settled = settle_database_family(&database);
    let admission = MemoryHostAdmission::default();

    capture_opencode_observations(
        &admission,
        &OpenCodeSource::with_database_for_project(database.clone(), project.clone()),
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    let frontier = admission
        .get_parse_offset(
            &ObservationScopeV1::Profile,
            super::OPENCODE_SQL_FRONTIER_KEY,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(
        frontier.byte_offset > 0,
        "a completed sweep must retain its durable high-water rowid"
    );
    let coverage = admission
        .get_parse_offset(&ObservationScopeV1::Profile, "host-coverage://opencode/v1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(coverage.file_id, 1);
    assert_eq!(coverage.byte_offset, 0);
    let reads_after_first_sweep = admission.session_message_read_count();
    let calls_after_first_sweep = admission.capture_call_counts();
    let mut completed_frontiers = Vec::new();
    for key in [
        crate::runtime::hosts::opencode_frontier::GENERATION_KEY,
        crate::runtime::hosts::opencode_frontier::REWRITE_KEY,
    ] {
        completed_frontiers.push((
            key,
            admission
                .get_parse_offset(&ObservationScopeV1::Profile, key)
                .await
                .unwrap()
                .unwrap(),
        ));
    }

    let restarted = capture_opencode_observations(
        &admission,
        &OpenCodeSource::with_database_for_project(database, project),
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    assert_eq!(restarted.stats.messages_upserted, 0);
    assert_eq!(
        admission.session_message_read_count(),
        reads_after_first_sweep,
        "a quiet restart must not repeat per-row durability lookups"
    );
    if settled {
        assert_eq!(
            admission.capture_call_counts(),
            calls_after_first_sweep,
            "a settled restart must not re-admit the unchanged native records"
        );
        for (key, before) in completed_frontiers {
            assert_eq!(
                admission
                    .get_parse_offset(&ObservationScopeV1::Profile, key)
                    .await
                    .unwrap()
                    .unwrap(),
                before,
                "a settled restart must not rewrite the completed frontier"
            );
        }
    }
}

#[tokio::test]
async fn byte_limited_page_restarts_retire_only_the_admitted_prefix() {
    let (_temp, project, database) = fixture();
    let writer = Connection::open(&database).unwrap();
    writer
        .execute_batch("DELETE FROM part; DELETE FROM message;")
        .unwrap();
    for index in 0..6 {
        let message = format!("bounded-{index}");
        writer
            .execute(
                "INSERT INTO message(id, session_id, time_created, data)
                 VALUES (?1, 'ses_project', ?2, ?3)",
                rusqlite::params![
                    message,
                    index,
                    json!({"role": "user", "time": {"created": index}}).to_string()
                ],
            )
            .unwrap();
        writer
            .execute(
                "INSERT INTO part(id, message_id, session_id, data)
                 VALUES (?1, ?2, 'ses_project', ?3)",
                rusqlite::params![
                    format!("bounded-part-{index}"),
                    message,
                    json!({"type": "text", "text": "x".repeat(4096)}).to_string()
                ],
            )
            .unwrap();
    }
    writer.close().unwrap();
    let settled = settle_database_family(&database);
    let source = OpenCodeSource::with_database_for_project(database, project);
    let admission = MemoryHostAdmission::default();
    let mut previous = 0;
    for pass in 1..=3 {
        let outcome = capture_opencode_observations(
            &admission,
            &source,
            ObservationScopeV1::Profile,
            Some(10 * 1024),
            &ObservationCancellation::default(),
        )
        .await
        .unwrap();
        assert_eq!(outcome.stats.messages_upserted, 2, "pass {pass}");
        let frontier = admission
            .get_parse_offset(
                &ObservationScopeV1::Profile,
                super::OPENCODE_SQL_FRONTIER_KEY,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frontier.byte_offset, previous + 2, "pass {pass}");
        assert_eq!(admission.observations().len() as u64, frontier.byte_offset);
        previous = frontier.byte_offset;
    }
    assert_eq!(previous, 6);
    if settled {
        assert_eq!(
            admission.capture_call_counts(),
            (0, 3),
            "each bounded restart admits only its new two-record prefix"
        );
    }
}

#[tokio::test]
async fn task_spawn_and_child_parent_reach_the_canonical_envelopes() {
    let (_temp, project, database) = fixture();
    let writer = Connection::open(&database).unwrap();
    writer
        .execute(
            "INSERT INTO session(id, parent_id, directory) VALUES ('ses_child', 'ses_project', ?1)",
            [project.to_string_lossy()],
        )
        .unwrap();
    for (message, session, part) in [
        (
            "msg_task",
            "ses_project",
            json!({
                "type": "tool", "tool": "task", "callID": "call_649e87f9",
                "state": {
                    "status": "completed", "input": {"description": "Survey the loom"},
                    "metadata": {"parentSessionId": "ses_project", "sessionId": "ses_child"},
                    "output": "done"
                }
            }),
        ),
        (
            "msg_child",
            "ses_child",
            json!({"type": "text", "text": "Survey the loom"}),
        ),
    ] {
        writer
            .execute(
                "INSERT INTO message(id, session_id, time_created, data) VALUES (?1, ?2, 2, ?3)",
                rusqlite::params![
                    message,
                    session,
                    json!({"role": "assistant", "time": {"created": 2}}).to_string()
                ],
            )
            .unwrap();
        writer
            .execute(
                "INSERT INTO part(id, message_id, session_id, data) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![
                    format!("part_{message}"),
                    message,
                    session,
                    part.to_string()
                ],
            )
            .unwrap();
    }
    drop(writer);
    let admission = MemoryHostAdmission::default();

    capture_opencode_observations(
        &admission,
        &OpenCodeSource::with_database_for_project(database, project),
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    let envelopes: Vec<CanonicalObservationEnvelopeV1> = admission
        .observations()
        .iter()
        .map(|stored| {
            CanonicalObservationEnvelopeV1::deserialize(stored.observation().payload()).unwrap()
        })
        .collect();
    let child = envelopes
        .iter()
        .find(|envelope| envelope.relations().session_id().as_str() == "ses_child")
        .expect("child message captured");
    assert_eq!(
        child
            .relations()
            .parent_session_id()
            .map(|parent| parent.as_str()),
        Some("ses_project")
    );
    let spawn = CanonicalObservationFactV1::Workflow {
        evidence_kind: CanonicalWorkflowEvidenceKindV1::Subagent,
        reference: Some("ses_child".to_owned()),
        content: Some(json!({"tool_use_id": "call_649e87f9", "text": "Survey the loom"})),
    };
    assert!(
        envelopes.iter().any(|envelope| {
            envelope.relations().session_id().as_str() == "ses_project"
                && envelope.facts().contains(&spawn)
        }),
        "the parent's task part records the spawn edge"
    );
    assert!(
        envelopes
            .iter()
            .filter(|envelope| envelope.relations().session_id().as_str() == "ses_project")
            .all(|envelope| envelope.relations().parent_session_id().is_none()),
        "a root session records no parent"
    );
}

#[tokio::test]
async fn wal_part_append_replaces_the_durable_message_with_complete_content() {
    let (_temp, project, database) = fixture();
    let source = OpenCodeSource::with_database_for_project(database.clone(), project);
    let admission = MemoryHostAdmission::default();

    capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    let initial_part_frontier = admission
        .get_parse_offset(
            &ObservationScopeV1::Profile,
            super::OPENCODE_PART_FRONTIER_KEY,
        )
        .await
        .unwrap()
        .unwrap();
    let writer = Connection::open(&database).unwrap();
    writer.pragma_update(None, "journal_mode", "WAL").unwrap();
    writer
        .execute(
            "INSERT INTO part(id, message_id, session_id, data)
             VALUES ('part_late', 'msg_ses_project', 'ses_project', ?1)",
            [json!({"type": "text", "text": "late-part"}).to_string()],
        )
        .unwrap();
    assert!(database.with_extension("db-wal").is_file());

    let updated = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    let updated_part_frontier = admission
        .get_parse_offset(
            &ObservationScopeV1::Profile,
            super::OPENCODE_PART_FRONTIER_KEY,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(updated_part_frontier.byte_offset > initial_part_frontier.byte_offset);
    assert_eq!(updated.scan_non_durable_units, 0);
    assert!(admission.observations().iter().any(|stored| {
        let payload = stored.observation().payload().to_string();
        payload.contains("secret-ses_project") && payload.contains("late-part")
    }));
    assert_eq!(updated.stats.messages_upserted, 1);
    drop(writer);
}

#[tokio::test]
async fn content_generation_sweep_recovers_deleted_and_reused_rowids() {
    let (_temp, project, database) = fixture();
    let source = OpenCodeSource::with_database_for_project(database.clone(), project);
    let admission = MemoryHostAdmission::default();

    capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    let connection = Connection::open(&database).unwrap();
    connection.execute("DELETE FROM part", ()).unwrap();
    connection.execute("DELETE FROM message", ()).unwrap();
    connection
        .execute(
            "INSERT INTO message(id, session_id, time_created, data)
             VALUES ('msg_reused', 'ses_project', 3, ?1)",
            [json!({"role": "assistant", "time": {"created": 3}}).to_string()],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO part(id, message_id, session_id, data)
             VALUES ('part_reused', 'msg_reused', 'ses_project', ?1)",
            [json!({"type": "text", "text": "reused-rowid-content"}).to_string()],
        )
        .unwrap();
    let reused_rowid: i64 = connection
        .query_row(
            "SELECT rowid FROM message WHERE id = 'msg_reused'",
            (),
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(reused_rowid, 1);
    drop(connection);

    let recovered = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    assert_eq!(recovered.stats.messages_upserted, 1);
    assert!(admission.observations().iter().any(|stored| {
        stored
            .observation()
            .payload()
            .to_string()
            .contains("reused-rowid-content")
    }));
}

#[tokio::test]
async fn profile_scope_is_the_complement_of_registered_project_scope() {
    let (_temp, project, database) = fixture();
    settle_database_family(&database);
    let source = OpenCodeSource::with_database_for_user(database.clone(), vec![project]);
    let admission = MemoryHostAdmission::default();

    let outcome = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    assert_eq!(outcome.stats.messages_upserted, 1);
    let observations = admission.observations();
    assert_eq!(observations.len(), 1);
    assert_eq!(
        observations[0].observation().source().session_id().as_str(),
        "ses_other"
    );

    // Removing a registered root expands profile scope even though the
    // settled database bytes and its rowid high-water marks are unchanged.
    let expanded = capture_opencode_observations(
        &admission,
        &OpenCodeSource::with_database_for_user(database, Vec::new()),
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_eq!(expanded.stats.messages_upserted, 1);
    assert_eq!(admission.observations().len(), 2);
    assert!(
        admission
            .observations()
            .iter()
            .any(|stored| { stored.observation().source().session_id().as_str() == "ses_project" })
    );
}

#[tokio::test]
async fn restored_linked_worktree_reconsiders_unchanged_native_history() {
    let (temp, project, database) = fixture();
    fs::create_dir_all(&project).unwrap();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("git")
            .args([
                "-c",
                "user.name=TraceDecay Test",
                "-c",
                "user.email=tracedecay-test@example.invalid",
                "-c",
                "commit.gpgsign=false",
            ])
            .arg("-C")
            .arg(&project)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {arguments:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "--quiet"]);
    git(&["commit", "--quiet", "--allow-empty", "-m", "scope fixture"]);
    let linked = temp.path().join("linked-worktree");
    let parked = temp.path().join("parked-worktree");
    git(&[
        "worktree",
        "add",
        "--quiet",
        "--detach",
        linked.to_str().unwrap(),
    ]);
    let writer = Connection::open(&database).unwrap();
    writer
        .execute(
            "UPDATE session SET directory = ?1 WHERE id = 'ses_project'",
            [linked.to_string_lossy()],
        )
        .unwrap();
    writer.close().unwrap();
    let settled = settle_database_family(&database);
    let native_bytes = fs::read(&database).unwrap();
    let source = OpenCodeSource::with_database_for_project(database.clone(), project.clone());
    let admission = MemoryHostAdmission::default();

    fs::rename(&linked, &parked).unwrap();
    let absent = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_eq!(absent.stats.messages_upserted, 0);
    assert!(admission.observations().is_empty());

    fs::rename(&parked, &linked).unwrap();
    let restored = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_eq!(restored.stats.messages_upserted, 1);
    let captured = admission.capture_call_counts();
    capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    if settled {
        assert_eq!(admission.capture_call_counts(), captured);
    }

    // A pass uses its captured ownership decisions consistently. If the
    // topology moves again between pages, revalidation detects the change
    // instead of certifying a mixture of old and new filtering decisions.
    let reader = tracedecay_rusqlite_runtime::open_verified_read_snapshot(&database).unwrap();
    let identity = reader.file_identity();
    let mut captured_source = super::OpenCodeScanSource {
        source_path: database.clone(),
        scope: super::OpenCodeSourceScope::Project(project),
        membership: None,
    };
    captured_source.membership = super::scope::sample(
        &captured_source,
        Some(reader),
        identity,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert!(captured_source.membership.is_some());
    let before = captured_source.settled_generation(Some(1)).unwrap();
    fs::rename(&linked, &parked).unwrap();
    let matcher = captured_source.scope_matcher();
    assert_eq!(
        matcher.membership(Some(&linked)),
        crate::runtime::shared::ProjectMembership::NoMatch
    );
    let mut budget = crate::runtime::host_scan::HostScanBudget::new(
        0,
        1,
        std::time::Instant::now() + crate::runtime::host_scan::HOST_SCAN_WINDOW,
        ObservationCancellation::default(),
    );
    assert!(captured_source.accepts_directory(linked.to_str().unwrap(), &matcher, &mut budget));
    let mut changed = captured_source.clone();
    changed.membership = super::scope::sample(
        &captured_source,
        None,
        identity,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_ne!(changed.settled_generation(Some(1)), Some(before));
    fs::rename(&parked, &linked).unwrap();
    assert_eq!(fs::read(&database).unwrap(), native_bytes);
}

#[tokio::test]
async fn unchanged_invalid_rows_never_become_complete_coverage() {
    for malformed in [true, false] {
        let (_temp, project, database) = fixture();
        let writer = Connection::open(&database).unwrap();
        if malformed {
            writer
                .execute(
                    "UPDATE message SET data = '{' WHERE session_id = 'ses_project'",
                    [],
                )
                .unwrap();
        } else {
            writer
                .execute(
                    "UPDATE part SET data = ?1 WHERE session_id = 'ses_project'",
                    [json!({
                        "type": "text",
                        "text": "x".repeat(super::MAX_NATIVE_JSON_BYTES + 1)
                    })
                    .to_string()],
                )
                .unwrap();
        }
        writer.close().unwrap();
        settle_database_family(&database);
        let source = OpenCodeSource::with_database_for_project(database, project);
        let admission = MemoryHostAdmission::default();
        for pass in 1..=3 {
            let outcome = capture_opencode_observations(
                &admission,
                &source,
                ObservationScopeV1::Profile,
                None,
                &ObservationCancellation::default(),
            )
            .await
            .unwrap();
            assert!(outcome.scan_non_durable_units > 0, "pass {pass}");
            assert!(admission.observations().is_empty());
            assert_partial_without_clean_generation(&admission).await;
        }
    }
}

async fn assert_partial_without_clean_generation(admission: &MemoryHostAdmission) {
    let coverage = admission
        .get_parse_offset(&ObservationScopeV1::Profile, "host-coverage://opencode/v1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(coverage.file_id, 2);
    assert!(coverage.byte_offset > 0);
    let generation = admission
        .get_parse_offset(
            &ObservationScopeV1::Profile,
            super::OPENCODE_GENERATION_FRONTIER_KEY,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(generation.byte_offset, 0);
}

#[tokio::test]
async fn known_quarantined_streams_keep_partial_coverage_without_recapture() {
    crate::runtime::jsonl_observation_admission::install_test_shared_jsonl_preparation_authority();
    let (temp, project, database) = fixture();
    settle_database_family(&database);
    let source = OpenCodeSource::with_database_for_project(database, project);
    let admission = MemoryHostAdmission::default();
    admission.fail_captures_for_session(
        "ses_project",
        crate::admission::HostAdmissionOutcome::deterministic_content_refusal(
            "opencode_test_content_refusal",
        ),
    );
    let hub = crate::runtime::hosts::codex::CodexDiscoveryHub::default();
    hub.register("opencode-test", Some(temp.path()));
    let mut first_attempts = None;
    for _ in 0..3 {
        let mut sweep = super::SourceSweep::new("opencode", Some((&hub, "opencode-test")));
        let outcome = super::capture_opencode_observations_with_sweep(
            &admission,
            &source,
            ObservationScopeV1::Profile,
            None,
            &ObservationCancellation::default(),
            &mut sweep,
        )
        .await
        .unwrap();
        assert!(
            !outcome.deferred_by_byte_cap,
            "quarantine alone must not schedule another history pass"
        );
        assert!(outcome.bytes_consumed > 0);
        assert_eq!(outcome.scan_non_durable_units, 0);
        assert!(admission.observations().is_empty());
        assert_partial_without_clean_generation(&admission).await;
        let attempts = admission.failed_session_capture_attempts();
        if let Some(first) = first_attempts {
            assert_eq!(attempts, first, "known quarantine must suppress recapture");
        } else {
            assert!(attempts > 0);
            first_attempts = Some(attempts);
        }
    }
}

#[tokio::test]
async fn oversized_prefix_cannot_exhaust_scan_budget_or_starve_later_record() {
    let (_temp, project, database) = fixture();
    let connection = Connection::open(&database).unwrap();
    connection
        .execute(
            "UPDATE message SET rowid = 10 WHERE id = 'msg_ses_project'",
            (),
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO message(rowid, id, session_id, time_created, data)
             VALUES (1, 'msg_a_oversized', 'ses_project', 0, ?1)",
            [json!({"role": "user", "time": {"created": 0}}).to_string()],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO part(id, message_id, session_id, data)
             VALUES ('part_a_oversized', 'msg_a_oversized', 'ses_project', ?1)",
            [json!({
                "type": "text",
                "text": "x".repeat(super::MAX_NATIVE_JSON_BYTES + 1)
            })
            .to_string()],
        )
        .unwrap();
    drop(connection);
    let source = OpenCodeSource::with_database_for_project(database, project);
    let admission = MemoryHostAdmission::default();
    let byte_cap = 64 * 1024;

    let outcome = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        Some(byte_cap),
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    assert!(outcome.bytes_consumed <= byte_cap);
    assert!(outcome.deferred_by_byte_cap);
    assert!(outcome.scan_input_bound_reached);
    assert_eq!(admission.observations().len(), 1);
}

#[tokio::test]
async fn malformed_prefix_cannot_starve_later_record() {
    let (_temp, project, database) = fixture();
    let connection = Connection::open(&database).unwrap();
    connection
        .execute(
            "UPDATE message SET rowid = 10 WHERE id = 'msg_ses_project'",
            (),
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO message(rowid, id, session_id, time_created, data)
             VALUES (1, 'msg_a_malformed', 'ses_project', 0, '{')",
            (),
        )
        .unwrap();
    drop(connection);
    let source = OpenCodeSource::with_database_for_project(database, project);
    let admission = MemoryHostAdmission::default();

    let outcome = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    assert!(outcome.deferred_by_byte_cap);
    assert_eq!(outcome.scan_non_durable_units, 1);
    assert_eq!(admission.observations().len(), 1);
}

#[tokio::test]
async fn wrong_typed_sqlite_ids_and_data_are_row_local_non_durable_records() {
    let (_temp, project, database) = fixture();
    let connection = Connection::open(&database).unwrap();
    connection
        .execute(
            "UPDATE message SET rowid = 10 WHERE id = 'msg_ses_project'",
            (),
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO message(rowid, id, session_id, time_created, data)
             VALUES (1, X'0102', 'ses_project', 0, '{}')",
            (),
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO message(rowid, id, session_id, time_created, data)
             VALUES (3, 'msg_wrong_data', 'ses_project', 0, 42)",
            (),
        )
        .unwrap();
    drop(connection);
    let admission = MemoryHostAdmission::default();

    let outcome = capture_opencode_observations(
        &admission,
        &OpenCodeSource::with_database_for_project(database, project),
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    assert_eq!(outcome.scan_non_durable_units, 2);
    assert_eq!(outcome.stats.messages_upserted, 1);
    assert_eq!(admission.observations().len(), 1);
}

#[tokio::test]
async fn cancellation_during_admission_is_typed_and_persists_no_payloads() {
    let (_temp, project, database) = fixture();
    let source = OpenCodeSource::with_database_for_project(database, project);
    let admission = MemoryHostAdmission::default();
    let cancellation = ObservationCancellation::default();
    admission.cancel_on_next_cursor_read(cancellation.clone());

    let error = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &cancellation,
    )
    .await
    .unwrap_err();

    assert!(matches!(
        error,
        TranscriptIngestError::Cancelled {
            provider: "opencode"
        }
    ));
    assert!(admission.observations().is_empty());
    assert!(
        admission
            .get_parse_offset(
                &ObservationScopeV1::Profile,
                super::OPENCODE_SQL_FRONTIER_KEY,
            )
            .await
            .unwrap()
            .is_none(),
        "cancelled admission must not retire the materialized prefix"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn unavailable_database_is_typed_instead_of_empty_success() {
    let temp = tempfile::TempDir::new().unwrap();
    let target = temp.path().join("outside.db");
    Connection::open(&target).unwrap();
    let database = temp.path().join("opencode.db");
    symlink(&target, &database).unwrap();
    let source =
        OpenCodeSource::with_database_for_project(database.clone(), temp.path().to_path_buf());

    let error = capture_opencode_observations(
        &MemoryHostAdmission::default(),
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap_err();

    assert!(matches!(
        error,
        crate::runtime::source::TranscriptIngestError::ScanIo {
            operation: "stat OpenCode database",
            path,
            ..
        } if path == database
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn linked_database_sidecar_is_rejected_before_snapshotting() {
    let (temp, project, database) = fixture();
    let external = temp.path().join("external-wal");
    fs::write(&external, b"foreign database bytes").unwrap();
    let wal = database.with_file_name(format!(
        "{}-wal",
        database.file_name().unwrap().to_string_lossy()
    ));
    symlink(&external, &wal).unwrap();
    let source = OpenCodeSource::with_database_for_project(database, project);

    let error = capture_opencode_observations(
        &MemoryHostAdmission::default(),
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap_err();

    assert!(matches!(
        error,
        crate::runtime::source::TranscriptIngestError::ScanIo {
            operation: "stat OpenCode database",
            path,
            ..
        } if path == wal
    ));
}

#[tokio::test]
async fn wal_resident_rows_are_captured_from_one_coherent_generation() {
    let (_temp, project, database) = fixture();
    let writer = Connection::open(&database).unwrap();
    writer.pragma_update(None, "journal_mode", "WAL").unwrap();
    writer
        .execute(
            "INSERT INTO message(id, session_id, time_created, data)
             VALUES ('msg_wal', 'ses_project', 2, ?1)",
            [json!({"role": "assistant", "time": {"created": 2}}).to_string()],
        )
        .unwrap();
    writer
        .execute(
            "INSERT INTO part(id, message_id, session_id, data)
             VALUES ('part_wal', 'msg_wal', 'ses_project', ?1)",
            [json!({"type": "text", "text": "wal-resident"}).to_string()],
        )
        .unwrap();
    assert!(database.with_extension("db-wal").is_file());

    let admission = MemoryHostAdmission::default();
    let outcome = capture_opencode_observations(
        &admission,
        &OpenCodeSource::with_database_for_project(database, project),
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    assert_eq!(outcome.stats.messages_upserted, 2);
    assert!(admission.observations().iter().any(|stored| {
        stored
            .observation()
            .payload()
            .to_string()
            .contains("wal-resident")
    }));
    drop(writer);
}

#[tokio::test]
async fn durable_sql_frontier_reaches_rows_beyond_a_poisoned_pass_after_restart() {
    let (_temp, project, database) = fixture();
    let connection = Connection::open(&database).unwrap();
    connection
        .execute("DELETE FROM part WHERE session_id = 'ses_project'", ())
        .unwrap();
    connection
        .execute("DELETE FROM message WHERE session_id = 'ses_project'", ())
        .unwrap();
    connection.execute_batch("BEGIN").unwrap();
    {
        let mut poison = connection
            .prepare(
                "INSERT INTO message(id, session_id, time_created, data)
                 VALUES (?1, 'ses_project', ?2, '{')",
            )
            .unwrap();
        for ordinal in 0..super::MAX_MESSAGES_PER_PASS {
            poison
                .execute(rusqlite::params![
                    format!("poison-{ordinal:05}"),
                    ordinal as i64
                ])
                .unwrap();
        }
    }
    connection.execute_batch("COMMIT").unwrap();
    connection
        .execute(
            "INSERT INTO message(id, session_id, time_created, data)
             VALUES ('after-poison', 'ses_project', 999999, ?1)",
            [json!({"role": "user", "time": {"created": 999999}}).to_string()],
        )
        .unwrap();
    connection
        .execute(
            "INSERT INTO part(id, message_id, session_id, data)
             VALUES ('after-poison-part', 'after-poison', 'ses_project', ?1)",
            [json!({"type": "text", "text": "fair-restart"}).to_string()],
        )
        .unwrap();
    drop(connection);

    let source = OpenCodeSource::with_database_for_project(database, project);
    let admission = MemoryHostAdmission::default();
    let first = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_eq!(first.stats.messages_upserted, 0);
    let mut frontier = admission
        .get_parse_offset(
            &ObservationScopeV1::Profile,
            super::OPENCODE_SQL_FRONTIER_KEY,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(frontier.byte_offset > 0);

    // How many restarts the poison costs is a property of the host, not of the
    // frontier contract. A pass ends at whichever bound trips first, and
    // `HOST_SCAN_WINDOW` trips before the `MAX_MESSAGES_PER_PASS` row budget on
    // any machine that cannot scan the whole poisoned span inside that window,
    // so "one restart clears every poisoned row" only holds on a fast, idle
    // host. What must hold everywhere is that the persisted frontier never
    // rewinds across a restart and that the row past the poison is eventually
    // admitted exactly once. Each restart that makes progress retires at least
    // one `MAX_MESSAGES_PER_PAGE` page, which bounds the poisoned span.
    let restart_bound = super::MAX_MESSAGES_PER_PASS / super::MAX_MESSAGES_PER_PAGE + 1;
    let mut upserted = first.stats.messages_upserted;
    let mut restarts = 0_usize;
    while upserted == 0 {
        restarts += 1;
        assert!(
            restarts <= restart_bound,
            "the poisoned span never yielded the row past it in {restart_bound} restarts; \
             the durable frontier stalled at {}",
            frontier.byte_offset
        );
        let resumed = capture_opencode_observations(
            &admission,
            &source,
            ObservationScopeV1::Profile,
            None,
            &ObservationCancellation::default(),
        )
        .await
        .unwrap();
        upserted += resumed.stats.messages_upserted;
        let resumed_frontier = admission
            .get_parse_offset(
                &ObservationScopeV1::Profile,
                super::OPENCODE_SQL_FRONTIER_KEY,
            )
            .await
            .unwrap()
            .unwrap();
        assert!(
            resumed_frontier.byte_offset >= frontier.byte_offset,
            "restart {restarts} rewound the durable frontier from {} to {}",
            frontier.byte_offset,
            resumed_frontier.byte_offset
        );
        frontier = resumed_frontier;
    }
    assert_eq!(upserted, 1);
    assert!(admission.observations().iter().any(|stored| {
        stored
            .observation()
            .payload()
            .to_string()
            .contains("fair-restart")
    }));
}

#[tokio::test]
async fn oversized_opencode_database_admits_its_project_session() {
    let (_temp, project, database) = fixture();
    let source = OpenCodeSource::with_database_for_project(database.clone(), project.clone());
    let admission = MemoryHostAdmission::default();
    capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    let writer = Connection::open(&database).unwrap();
    writer
        .execute(
            "INSERT INTO session(id, directory) VALUES ('ses_large', ?1)",
            [project.to_string_lossy()],
        )
        .unwrap();
    writer
        .execute(
            "INSERT INTO message(id, session_id, time_created, data)
             VALUES ('msg_large', 'ses_large', 4, ?1)",
            [json!({"role": "user", "time": {"created": 4}}).to_string()],
        )
        .unwrap();
    writer
        .execute(
            "INSERT INTO part(id, message_id, session_id, data)
             VALUES ('part_large', 'msg_large', 'ses_large', ?1)",
            [json!({"type": "text", "text": "oversized-db-visible"}).to_string()],
        )
        .unwrap();
    drop(writer);
    let file = std::fs::OpenOptions::new()
        .write(true)
        .open(&database)
        .unwrap();
    file.set_len(560 * 1024 * 1024).unwrap();
    drop(file);
    assert!(std::fs::metadata(&database).unwrap().len() > 512 * 1024 * 1024);

    let outcome = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    let coverage = admission
        .get_parse_offset(&ObservationScopeV1::Profile, "host-coverage://opencode/v1")
        .await
        .unwrap()
        .unwrap();
    let admitted = admission.observations().iter().any(|stored| {
        stored.observation().source().session_id().as_str() == "ses_large"
            && stored
                .observation()
                .payload()
                .to_string()
                .contains("oversized-db-visible")
    });
    assert!(
        admitted,
        "oversized OpenCode database must admit ses_large; admitted={admitted} coverage_file_id={} deferred_units={} messages_upserted={}",
        coverage.file_id, coverage.byte_offset, outcome.stats.messages_upserted
    );
    assert_eq!(coverage.file_id, 1);
    assert_eq!(coverage.byte_offset, 0);
}

#[tokio::test]
async fn appended_opencode_messages_are_admitted_without_repeating_earlier_ones() {
    let (_temp, project, database) = fixture();
    let source = OpenCodeSource::with_database_for_project(database.clone(), project.clone());
    let admission = MemoryHostAdmission::default();
    capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    let before = admission.observations().len();
    assert!(
        admission.observations().iter().any(|stored| {
            stored
                .observation()
                .payload()
                .to_string()
                .contains("secret-ses_project")
        }),
        "the original project session must be admitted before the append"
    );

    let writer = Connection::open(&database).unwrap();
    for (id, text) in [
        ("msg_appended_a", "appended-only-a"),
        ("msg_appended_b", "appended-only-b"),
    ] {
        writer
            .execute(
                "INSERT INTO message(id, session_id, time_created, data)
                 VALUES (?1, 'ses_project', 5, ?2)",
                rusqlite::params![
                    id,
                    json!({"role": "user", "time": {"created": 5}}).to_string()
                ],
            )
            .unwrap();
        writer
            .execute(
                "INSERT INTO part(id, message_id, session_id, data)
                 VALUES (?1, ?2, 'ses_project', ?3)",
                rusqlite::params![
                    format!("part_{id}"),
                    id,
                    json!({"type": "text", "text": text}).to_string()
                ],
            )
            .unwrap();
    }
    drop(writer);

    let appended = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    let observations = admission.observations();
    assert!(observations.iter().any(|stored| {
        stored
            .observation()
            .payload()
            .to_string()
            .contains("secret-ses_project")
    }));
    assert!(observations.iter().any(|stored| {
        stored
            .observation()
            .payload()
            .to_string()
            .contains("appended-only-a")
    }));
    assert!(observations.iter().any(|stored| {
        stored
            .observation()
            .payload()
            .to_string()
            .contains("appended-only-b")
    }));
    assert_eq!(observations.len(), before + 2);
    assert_eq!(appended.stats.messages_upserted, 2);
}

#[tokio::test]
async fn orphaned_session_rows_cannot_stall_message_or_part_frontiers() {
    let (_temp, project, database) = fixture();
    let source = OpenCodeSource::with_database_for_project(database.clone(), project);
    let admission = MemoryHostAdmission::default();
    capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    // More than a full page of messages and parts whose session row is gone,
    // followed by one new message and one late part on a live session.
    let writer = Connection::open(&database).unwrap();
    for index in 0..super::MAX_MESSAGES_PER_PAGE * 2 {
        let id = format!("msg_orphan_{index:03}");
        writer
            .execute(
                "INSERT INTO message(id, session_id, time_created, data)
                 VALUES (?1, 'ses_deleted', 2, ?2)",
                rusqlite::params![
                    id,
                    json!({"role": "user", "time": {"created": 2}}).to_string()
                ],
            )
            .unwrap();
        writer
            .execute(
                "INSERT INTO part(id, message_id, session_id, data)
                 VALUES (?1, ?2, 'ses_deleted', ?3)",
                rusqlite::params![
                    format!("part_{id}"),
                    id,
                    json!({"type": "text", "text": "orphan"}).to_string()
                ],
            )
            .unwrap();
    }
    writer
        .execute(
            "INSERT INTO message(id, session_id, time_created, data)
             VALUES ('msg_after_orphans', 'ses_project', 3, ?1)",
            [json!({"role": "user", "time": {"created": 3}}).to_string()],
        )
        .unwrap();
    for (id, message_id, text) in [
        (
            "part_after_orphans",
            "msg_after_orphans",
            "after-orphans-message",
        ),
        (
            "part_late_after_orphans",
            "msg_ses_project",
            "after-orphans-part",
        ),
    ] {
        writer
            .execute(
                "INSERT INTO part(id, message_id, session_id, data)
                 VALUES (?1, ?2, 'ses_project', ?3)",
                rusqlite::params![
                    id,
                    message_id,
                    json!({"type": "text", "text": text}).to_string()
                ],
            )
            .unwrap();
    }
    drop(writer);

    capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    let payloads = admission
        .observations()
        .iter()
        .map(|stored| stored.observation().payload().to_string())
        .collect::<Vec<_>>();
    for expected in ["after-orphans-message", "after-orphans-part"] {
        assert!(
            payloads.iter().any(|payload| payload.contains(expected)),
            "{expected} must be admitted past the orphaned rows"
        );
    }
    assert!(
        !payloads
            .iter()
            .any(|payload| payload.contains("msg_orphan_"))
    );
}

#[tokio::test]
async fn missing_opencode_database_names_its_coverage_reason() {
    let temp = tempfile::TempDir::new().unwrap();
    let source = OpenCodeSource::with_database_for_project(
        temp.path().join("missing-opencode.db"),
        temp.path().join("project"),
    );
    let admission = MemoryHostAdmission::default();
    // Unreleased packed shape: state 3 with the missing-database reason in bits 8+.
    admission
        .advance_parse_offset(
            &ObservationScopeV1::Profile,
            "host-coverage://opencode/v1",
            ParseOffset {
                byte_offset: 1,
                mtime: 1,
                file_id: 259,
            },
        )
        .await
        .unwrap();

    capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();

    let coverage = admission
        .get_parse_offset(&ObservationScopeV1::Profile, "host-coverage://opencode/v1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(coverage.file_id, 4);
}

#[tokio::test]
async fn wal_reuse_updates_existing_parts_without_changing_file_headers() {
    let (_temp, project, database) = fixture();
    let source = OpenCodeSource::with_database_for_project(database.clone(), project);
    let writer = Connection::open(&database).unwrap();
    writer.pragma_update(None, "journal_mode", "WAL").unwrap();
    writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    for index in 0..3 {
        writer
            .execute(
                "INSERT INTO message(id, session_id, time_created, data)
             VALUES (?1, 'ses_project', 2, ?2)",
                rusqlite::params![
                    format!("unchanged-{index}"),
                    json!({"role": "user"}).to_string()
                ],
            )
            .unwrap();
        writer
            .execute(
                "INSERT INTO part(id, message_id, session_id, data)
             VALUES (?1, ?1, 'ses_project', ?2)",
                rusqlite::params![
                    format!("unchanged-{index}"),
                    json!({"type": "text", "text": format!("unchanged sibling {index}")})
                        .to_string()
                ],
            )
            .unwrap();
    }
    let update = |text: &str| {
        writer
            .execute(
                "UPDATE part SET data = ?1 WHERE id = 'part_ses_project'",
                [json!({"type": "text", "text": text}).to_string()],
            )
            .unwrap();
    };
    for index in 0..32 {
        update(&format!("warm-{index}"));
    }
    writer
        .execute_batch("PRAGMA wal_checkpoint(RESTART)")
        .unwrap();
    update("first-reused-wal-content");
    settle_database_family(&database);
    let header = fs::read(&database).unwrap()[..100].to_vec();
    let wal = database.with_extension("db-wal");
    let wal_header = fs::read(&wal).unwrap()[..32].to_vec();
    let wal_len = fs::metadata(&wal).unwrap().len();
    let admission = MemoryHostAdmission::default();
    let first = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_eq!(first.stats.messages_upserted, 4);
    update("second-reused-wal-content");
    assert_eq!(header, fs::read(&database).unwrap()[..100]);
    assert_eq!(wal_header, fs::read(&wal).unwrap()[..32]);
    assert_eq!(wal_len, fs::metadata(&wal).unwrap().len());
    let settled = settle_database_family(&database);
    let settled_family = family_stamp(&database);
    let updated = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_eq!(updated.stats.messages_upserted, 1);
    assert!(admission.observations().iter().any(|stored| {
        stored
            .observation()
            .payload()
            .to_string()
            .contains("second-reused-wal-content")
    }));
    let updated_state = pass_state(&admission, &database).await;
    let calls_before = admission.capture_call_counts();
    let unchanged = capture_opencode_observations(
        &admission,
        &source,
        ObservationScopeV1::Profile,
        None,
        &ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_eq!(unchanged.stats.messages_upserted, 0);
    let calls_after = admission.capture_call_counts();
    assert_eq!(calls_after.0 - calls_before.0, 0, "no scalar fallback");
    assert!(
        calls_after.1 - calls_before.1 <= 1,
        "unchanged siblings share one admission window"
    );
    let unchanged_state = pass_state(&admission, &database).await;
    if settled {
        assert_eq!(
            calls_after,
            calls_before,
            "the settled WAL witness must make the following unchanged pass read-only: {}; \
             settled family {settled_family:?}; after updated pass {updated_state:?}; \
             after unchanged pass {unchanged_state:?}",
            extra_capture_cause(&settled_family, &updated_state, &unchanged_state)
        );
    }
}

#[tokio::test]
async fn opening_the_read_snapshot_leaves_the_wal_family_witness_unchanged() {
    use crate::runtime::host_scan::{HOST_SCAN_WINDOW, HostScanBudget};
    use crate::runtime::hosts::opencode_snapshot::{OpenedOpenCodeDatabase, open_database};
    let (_temp, _project, database) = fixture();
    let writer = Connection::open(&database).unwrap();
    writer.pragma_update(None, "journal_mode", "WAL").unwrap();
    writer.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    writer
        .execute(
            "UPDATE part SET data = ?1 WHERE id = 'part_ses_project'",
            [json!({"type": "text", "text": "wal-resident"}).to_string()],
        )
        .unwrap();
    let settled = settle_database_family(&database);
    let before = family_stamp(&database);
    assert!(
        before.wal.is_some(),
        "the writer must leave a WAL to witness"
    );
    let budget = HostScanBudget::new(
        1024 * 1024,
        100,
        std::time::Instant::now() + HOST_SCAN_WINDOW,
        ObservationCancellation::default(),
    );
    let (opened, _) = open_database(database.clone(), budget).await.unwrap();
    let OpenedOpenCodeDatabase::Ready(opened) = opened else {
        panic!("read snapshot refused")
    };
    let after = family_stamp(&database);
    if settled {
        assert_eq!(
            after, before,
            "opening the verified read snapshot moved database or WAL length or change time"
        );
        assert!(
            opened.settled_generation.is_some(),
            "an unmoved settled family must yield a settled generation"
        );
    }
    drop(opened);
    drop(writer);
}

const RETAINED_PROJECT_PAYLOAD: &str = r#"{"message":{"id":"msg_ses_project","role":"user","sessionID":"ses_project","time":{"created":1}},"parts":[{"id":"part_ses_project","text":"secret-ses_project","type":"text"}],"transcript_path":"{transcript}"}"#;

#[tokio::test]
async fn retained_read_snapshot_keeps_reference_scope_and_payload_together() {
    use super::{
        OpenCodePageCursor, OpenCodeScanKind, OpenCodeScanSource, OpenCodeSourceScope,
        materialize_reference_page, scan_reference_page,
    };
    use crate::runtime::host_scan::{HOST_SCAN_WINDOW, HostScanBudget};
    use crate::runtime::hosts::opencode_snapshot::{OpenedOpenCodeDatabase, open_database};
    let (_temp, project, database) = fixture();
    let writer = Connection::open(&database).unwrap();
    writer.pragma_update(None, "journal_mode", "WAL").unwrap();
    let budget = HostScanBudget::new(
        1024 * 1024,
        100,
        std::time::Instant::now() + HOST_SCAN_WINDOW,
        ObservationCancellation::default(),
    );
    let (opened, budget) = open_database(database.clone(), budget).await.unwrap();
    let OpenedOpenCodeDatabase::Ready(reader) = opened else {
        panic!("read snapshot refused")
    };
    let source = OpenCodeScanSource {
        source_path: database,
        scope: OpenCodeSourceScope::Project(project),
        membership: None,
    };
    let (references, budget) = scan_reference_page(
        reader.reader.connection(),
        &source,
        OpenCodeScanKind::Messages,
        OpenCodePageCursor::default(),
        budget,
    )
    .unwrap();
    assert_eq!(references.references.len(), 1);
    writer
        .execute_batch(
            "BEGIN;
        DELETE FROM part WHERE session_id = 'ses_project';
        DELETE FROM message WHERE session_id = 'ses_project';
        INSERT INTO message(rowid, id, session_id, time_created, data)
        VALUES (1, 'foreign-replacement', 'ses_other', 2, '{\"role\":\"user\"}');
        INSERT INTO part(id, message_id, session_id, data)
        VALUES ('foreign-part', 'foreign-replacement', 'ses_other',
        '{\"type\":\"text\",\"text\":\"foreign-secret\"}');
        COMMIT;",
        )
        .unwrap();
    let (page, budget) = materialize_reference_page(
        reader.reader.connection(),
        &source,
        references.references,
        budget,
    )
    .unwrap();
    assert_eq!(
        page.records.len(),
        1,
        "snapshot hydration: fully_processed={}, input_bytes={}, evidence={:?}",
        page.fully_processed,
        page.input_bytes,
        budget.evidence()
    );
    let payload = String::from_utf8(page.records[0].payload.clone()).unwrap();
    let transcript = serde_json::to_string(&source.source_path).unwrap();
    let expected =
        RETAINED_PROJECT_PAYLOAD.replace("{transcript}", &transcript[1..transcript.len() - 1]);
    assert_eq!(payload, expected);
    assert!(!payload.contains("foreign-secret") && page.records[0].session_id == "ses_project");
}

#[tokio::test]
async fn page_snapshot_refuses_a_replaced_database_identity() {
    use super::{
        OpenCodePageCursor, OpenCodeScanKind, OpenCodeScanSource, OpenCodeSourceScope,
        scan_materialized_page,
    };
    use crate::runtime::host_scan::{HOST_SCAN_WINDOW, HostScanBudget};
    use crate::runtime::hosts::opencode_snapshot::{OpenedOpenCodeDatabase, open_database};
    let (_temp, project, database) = fixture();
    let (_other_temp, _, replacement) = fixture();
    let budget = HostScanBudget::new(
        1024 * 1024,
        100,
        std::time::Instant::now() + HOST_SCAN_WINDOW,
        ObservationCancellation::default(),
    );
    let (opened, budget) = open_database(database.clone(), budget).await.unwrap();
    let OpenedOpenCodeDatabase::Ready(opened) = opened else {
        panic!("read snapshot refused")
    };
    let identity = opened.source_file_identity;
    drop(opened);
    fs::remove_file(&database).unwrap();
    fs::rename(replacement, &database).unwrap();
    let source = OpenCodeScanSource {
        source_path: database,
        scope: OpenCodeSourceScope::Project(project),
        membership: None,
    };
    assert!(matches!(
        scan_materialized_page(
            &source,
            OpenCodeScanKind::Messages,
            OpenCodePageCursor::default(),
            budget,
            false,
            identity
        ),
        Err(TranscriptIngestError::ScanGenerationChanged { .. })
    ));
}
