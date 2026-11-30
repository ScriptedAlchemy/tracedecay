//! Real source-open cost and freshness through registered Cursor admission.

use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::mem::size_of;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::read_unaligned;

use tracedecay_domain::{
    ObservationSourceCursorV1, ObservationSourceIdentityV1, ProjectId, ProviderId, SessionId,
};
use tracedecay_private_fs::{ChangeClockReading, RewriteWitness};
use tracedecay_project::test_support::host_admission::HostAdmissionTestRuntimeV1;
use tracedecay_sessions::admission::HostAdmissionScope;
use tracedecay_sessions::runtime::hosts::cursor::{
    CursorTranscriptIngestStats, try_ingest_cursor_transcript_event_capped_with_admission,
};
use tracedecay_sessions::runtime::source::TranscriptIngestResult;

use crate::restart_atomicity::mark_test_project;
use crate::support::init_project_at;

const INITIAL: &str = concat!(
    "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"polling initial marker\"}]}}\n",
    "{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"polling response marker\"}]}}\n",
);
const APPENDED: &str = "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"polling appended marker\"}]}}\n";

struct SourceOpenWatch(File);

impl SourceOpenWatch {
    fn new(path: &Path) -> Self {
        // SAFETY: these are supported flags; a successful descriptor is owned.
        let descriptor = unsafe { libc::inotify_init1(libc::IN_CLOEXEC | libc::IN_NONBLOCK) };
        assert!(descriptor >= 0, "create source-open observer");
        // SAFETY: the new descriptor has no other owner.
        let reader = unsafe { File::from_raw_fd(descriptor) };
        let path = CString::new(path.as_os_str().as_bytes()).unwrap();
        // Include closes so repeated opens cannot coalesce into one queued
        // event. A watch on the file itself has no variable-length name data.
        let mask = libc::IN_OPEN | libc::IN_CLOSE_NOWRITE | libc::IN_CLOSE_WRITE;
        // SAFETY: the descriptor is live and the path is NUL-terminated.
        let watch = unsafe { libc::inotify_add_watch(reader.as_raw_fd(), path.as_ptr(), mask) };
        assert!(watch >= 0, "watch the actual transcript");
        Self(reader)
    }

    fn drain_opens(&mut self) -> usize {
        let mut opens = 0;
        let mut buffer = [0_u8; 4096];
        loop {
            let count = match self.0.read(&mut buffer) {
                Ok(0) => panic!("source-open observer ended unexpectedly"),
                Ok(count) => count,
                Err(error) if error.kind() == ErrorKind::WouldBlock => return opens,
                Err(error) => panic!("read source-open events: {error}"),
            };
            let event_size = size_of::<libc::inotify_event>();
            assert_eq!(count % event_size, 0);
            for bytes in buffer[..count].chunks_exact(event_size) {
                // SAFETY: the chunk contains one complete event; byte buffers
                // need not have inotify_event alignment.
                let event = unsafe { read_unaligned(bytes.as_ptr().cast::<libc::inotify_event>()) };
                assert_eq!(event.len, 0);
                match event.mask {
                    libc::IN_OPEN => opens += 1,
                    libc::IN_CLOSE_NOWRITE | libc::IN_CLOSE_WRITE => {}
                    unexpected => panic!("lost or unexpected source-open event: {unexpected}"),
                }
            }
        }
    }
}

fn settle_source(path: &Path) {
    for _ in 0..10_000_000_u32 {
        let clock = ChangeClockReading::now();
        let metadata = fs::metadata(path).unwrap();
        if RewriteWitness::native_path_stamp(path, &metadata, clock).is_settled() {
            return;
        }
        std::thread::yield_now();
    }
    panic!("source change time never left its filesystem clock quantum");
}

async fn registered_scope(
    root: &Path,
    label: &str,
) -> (HostAdmissionTestRuntimeV1, ProjectId, PathBuf) {
    let project = root.join(format!("project-{label}"));
    init_project_at(&project);
    let project_id = mark_test_project(&project);
    let runtime = HostAdmissionTestRuntimeV1::project(
        root.join(format!("profile-{label}")),
        &project,
        project_id.clone(),
    )
    .await
    .unwrap();
    (runtime, project_id, project)
}

fn event(project: &Path, transcript: &Path) -> String {
    serde_json::json!({
        "session_id": "source-polling-session",
        "transcript_path": transcript,
        "cwd": project,
    })
    .to_string()
}

async fn ingest(
    runtime: &HostAdmissionTestRuntimeV1,
    project_id: &ProjectId,
    event: &str,
) -> TranscriptIngestResult<CursorTranscriptIngestStats> {
    try_ingest_cursor_transcript_event_capped_with_admission(
        event,
        project_id.clone(),
        &runtime.facade(),
        None,
    )
    .await
}

async fn cursor(runtime: &HostAdmissionTestRuntimeV1) -> ObservationSourceCursorV1 {
    let source = ObservationSourceIdentityV1::for_provider(
        ProviderId::new("cursor").unwrap(),
        SessionId::new("source-polling-session").unwrap(),
    )
    .unwrap();
    runtime
        .project_observation_source_cursor_for_test(&source)
        .await
        .unwrap()
        .expect("ingest committed a source cursor")
}

fn assert_replayed(stats: CursorTranscriptIngestStats) {
    assert!(stats.exact_duplicate);
    assert!(!stats.source_deferred);
    assert_eq!(stats.observations_committed, 0);
    assert_eq!(stats.bytes_consumed, 0);
}

#[tokio::test]
async fn unchanged_cursor_ingest_avoids_source_opens_in_each_registered_scope() {
    let temporary = tempfile::tempdir().unwrap();
    let transcript = temporary.path().join("session.jsonl");
    fs::write(&transcript, INITIAL).unwrap();
    settle_source(&transcript);
    let mut opens = SourceOpenWatch::new(&transcript);

    for (scope, label) in ["first", "second"].into_iter().enumerate() {
        let (runtime, project_id, project) = registered_scope(temporary.path(), label).await;
        let event = event(&project, &transcript);
        let initial = ingest(&runtime, &project_id, &event).await.unwrap();
        assert_eq!(initial.observations_committed, 2);
        let initial_opens = opens.drain_opens();
        if scope == 0 {
            assert!(initial_opens > 0, "the cold source must prove its bytes");
        }
        // Raw pages may be shared, but each scope must commit its own cursor
        // and observations before it can resume from that checkpoint.
        let before = cursor(&runtime).await;
        for poll in 1..=16 {
            // Different supported hook budgets require different prepared
            // pages, so page reuse cannot hide a source-reader open.
            let cap = u64::try_from(scope * 16 + poll).unwrap();
            assert_replayed(
                try_ingest_cursor_transcript_event_capped_with_admission(
                    &event,
                    project_id.clone(),
                    &runtime.facade(),
                    Some(cap),
                )
                .await
                .unwrap(),
            );
            assert_eq!(
                opens.drain_opens(),
                0,
                "a settled, fully ingested transcript must not be reopened"
            );
        }
        let after = cursor(&runtime).await;
        assert_eq!(before, after);
        let messages = runtime
            .search_project_session_messages_for_test(
                "cursor",
                Some(project.to_string_lossy().as_ref()),
                "polling",
                10,
            )
            .await
            .unwrap();
        let mut projected = messages
            .iter()
            .map(|hit| hit.message.text.as_str())
            .collect::<Vec<_>>();
        projected.sort_unstable();
        assert_eq!(
            projected,
            ["polling initial marker", "polling response marker"]
        );
    }
}

#[tokio::test]
async fn unchanged_session_health_avoids_source_opens_in_each_registered_scope() {
    let temporary = tempfile::tempdir().unwrap();
    let transcript = temporary.path().join("session.jsonl");
    fs::write(&transcript, INITIAL).unwrap();
    settle_source(&transcript);
    let mut opens = SourceOpenWatch::new(&transcript);

    for label in ["health-first", "health-second"] {
        let (runtime, project_id, project) = registered_scope(temporary.path(), label).await;
        let event = event(&project, &transcript);
        assert_eq!(
            ingest(&runtime, &project_id, &event)
                .await
                .unwrap()
                .observations_committed,
            2
        );
        opens.drain_opens();
        // Positive control: the observer must distinguish each repeated open
        // from its intervening close, even with one unchanged inode.
        for _ in 0..32 {
            drop(File::open(&transcript).unwrap());
        }
        assert_eq!(opens.drain_opens(), 32);

        let registered = runtime
            .registered_database(HostAdmissionScope::Project)
            .unwrap();
        let cold = registered
            .session_ingest_health_for_provider(Some("cursor"))
            .await
            .unwrap();
        assert_eq!(cold.tracked_transcripts, 1);
        assert_eq!((cold.pending_transcripts, cold.pending_bytes), (0, 0));
        assert_eq!(
            opens.drain_opens(),
            1,
            "each registered store must verify its own admitted prefix"
        );
        for _ in 0..32 {
            assert_eq!(
                registered
                    .session_ingest_health_for_provider(Some("cursor"))
                    .await
                    .unwrap(),
                cold
            );
        }
        assert_eq!(
            opens.drain_opens(),
            0,
            "unchanged health polls must reuse the store's byte-verified proof"
        );
    }
}

#[tokio::test]
async fn source_changes_reopen_and_revalidate_before_cursor_admission() {
    let temporary = tempfile::tempdir().unwrap();
    let transcript = temporary.path().join("session.jsonl");
    fs::write(&transcript, INITIAL).unwrap();
    settle_source(&transcript);
    let (runtime, project_id, project) = registered_scope(temporary.path(), "changes").await;
    let event = event(&project, &transcript);
    let mut opens = SourceOpenWatch::new(&transcript);
    assert_eq!(
        ingest(&runtime, &project_id, &event)
            .await
            .unwrap()
            .observations_committed,
        2
    );
    assert!(opens.drain_opens() > 0);

    OpenOptions::new()
        .append(true)
        .open(&transcript)
        .unwrap()
        .write_all(APPENDED.as_bytes())
        .unwrap();
    assert!(opens.drain_opens() > 0, "drain the fixture writer");
    settle_source(&transcript);
    let appended = ingest(&runtime, &project_id, &event).await.unwrap();
    assert_eq!(appended.observations_committed, 1);
    assert!(
        opens.drain_opens() > 0,
        "new bytes must be opened and admitted"
    );
    assert_replayed(ingest(&runtime, &project_id, &event).await.unwrap());
    assert_eq!(opens.drain_opens(), 0);
    let before_rewrite = cursor(&runtime).await;

    let before = fs::metadata(&transcript).unwrap();
    let original = format!("{INITIAL}{APPENDED}");
    let replacement = original.replace("initial", "updated");
    assert_eq!(original.len(), replacement.len());
    fs::write(&transcript, &replacement).unwrap();
    filetime::set_file_mtime(
        &transcript,
        filetime::FileTime::from_last_modification_time(&before),
    )
    .unwrap();
    assert_eq!(before.len(), fs::metadata(&transcript).unwrap().len());
    assert_eq!(
        before.modified().unwrap(),
        fs::metadata(&transcript).unwrap().modified().unwrap()
    );
    assert!(opens.drain_opens() > 0, "drain the fixture rewrite");
    settle_source(&transcript);
    let rewritten = ingest(&runtime, &project_id, &event).await.unwrap();
    assert!(rewritten.observations_committed > 0);
    assert!(
        opens.drain_opens() > 0,
        "restored mtime cannot hide a rewrite"
    );
    let after_rewrite = cursor(&runtime).await;
    assert_ne!(before_rewrite.generation(), after_rewrite.generation());
    assert_replayed(ingest(&runtime, &project_id, &event).await.unwrap());
    assert_eq!(opens.drain_opens(), 0);

    let rotated = temporary.path().join("rotated.jsonl");
    fs::write(&rotated, &replacement).unwrap();
    filetime::set_file_mtime(
        &rotated,
        filetime::FileTime::from_last_modification_time(&fs::metadata(&transcript).unwrap()),
    )
    .unwrap();
    drop(opens);
    fs::rename(&rotated, &transcript).unwrap();
    settle_source(&transcript);
    let mut opens = SourceOpenWatch::new(&transcript);
    assert_replayed(ingest(&runtime, &project_id, &event).await.unwrap());
    assert!(opens.drain_opens() > 0, "a new inode must prove its bytes");
    assert_eq!(after_rewrite, cursor(&runtime).await);
    assert_replayed(ingest(&runtime, &project_id, &event).await.unwrap());
    assert_eq!(opens.drain_opens(), 0);

    drop(opens);
    fs::remove_file(&transcript).unwrap();
    let missing = ingest(&runtime, &project_id, &event).await.unwrap();
    assert!(!missing.exact_duplicate);
    assert_eq!(missing.observations_committed, 0);
    assert_eq!(missing.bytes_consumed, 0);
    assert_eq!(after_rewrite, cursor(&runtime).await);
    fs::write(&transcript, &replacement).unwrap();
    settle_source(&transcript);
    let mut opens = SourceOpenWatch::new(&transcript);
    assert_replayed(ingest(&runtime, &project_id, &event).await.unwrap());
    assert!(opens.drain_opens() > 0, "missing files must not be cached");
    assert_replayed(ingest(&runtime, &project_id, &event).await.unwrap());
    assert_eq!(opens.drain_opens(), 0);
}

#[tokio::test]
async fn a_retargeted_transcript_symlink_reads_its_new_inode() {
    let temporary = tempfile::tempdir().unwrap();
    let first_target = temporary.path().join("first.jsonl");
    let second_target = temporary.path().join("second.jsonl");
    let transcript = temporary.path().join("session.jsonl");
    fs::write(&first_target, INITIAL).unwrap();
    let replacement = INITIAL.replace("initial", "updated");
    assert_eq!(replacement.len(), INITIAL.len());
    fs::write(&second_target, replacement).unwrap();
    filetime::set_file_mtime(
        &second_target,
        filetime::FileTime::from_last_modification_time(&fs::metadata(&first_target).unwrap()),
    )
    .unwrap();
    std::os::unix::fs::symlink(&first_target, &transcript).unwrap();
    settle_source(&first_target);
    settle_source(&second_target);
    let (runtime, project_id, project) = registered_scope(temporary.path(), "symlink").await;
    let event = event(&project, &transcript);
    let mut first_opens = SourceOpenWatch::new(&first_target);
    let mut second_opens = SourceOpenWatch::new(&second_target);
    assert_eq!(
        ingest(&runtime, &project_id, &event)
            .await
            .unwrap()
            .observations_committed,
        2
    );
    assert!(first_opens.drain_opens() > 0);
    assert_eq!(second_opens.drain_opens(), 0);
    assert_replayed(ingest(&runtime, &project_id, &event).await.unwrap());
    assert_eq!(first_opens.drain_opens(), 0);
    let before = cursor(&runtime).await;

    let new_link = temporary.path().join("new-link");
    std::os::unix::fs::symlink(&second_target, &new_link).unwrap();
    fs::rename(&new_link, &transcript).unwrap();
    assert_eq!(first_opens.drain_opens(), 0);
    assert_eq!(second_opens.drain_opens(), 0);
    assert!(
        ingest(&runtime, &project_id, &event)
            .await
            .unwrap()
            .observations_committed
            > 0
    );
    assert!(second_opens.drain_opens() > 0);
    assert_eq!(first_opens.drain_opens(), 0);
    assert_ne!(before.generation(), cursor(&runtime).await.generation());
    assert_replayed(ingest(&runtime, &project_id, &event).await.unwrap());
    assert_eq!(second_opens.drain_opens(), 0);
}
