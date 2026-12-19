use std::fs;

use serde_json::json;
use tempfile::TempDir;

use super::*;
use crate::admission::test_support::MemoryHostAdmission;
use crate::runtime::hosts::claude::{ClaudeSourceScanIdentity, scan_claude_source_frames};
use crate::runtime::source::{JsonlPrefixRecovery, spin_until_jsonl_change_settled};

#[path = "tests/projection.rs"]
mod projection;

struct Fixture {
    temp: TempDir,
    home: PathBuf,
    profile: PathBuf,
    transcript: PathBuf,
    admission: MemoryHostAdmission,
}

impl Fixture {
    fn new(session_id: &str) -> Self {
        let temp = TempDir::new().expect("temporary observation fixture");
        let home = temp.path().join("home");
        Self::new_with_temp_and_home(session_id, temp, home)
    }

    fn new_with_temp_and_home(session_id: &str, temp: TempDir, home: PathBuf) -> Self {
        let profile = home.join(".tracedecay");
        let transcript = home
            .join(".claude/projects/project-scope")
            .join(format!("{session_id}.jsonl"));
        fs::create_dir_all(transcript.parent().expect("transcript parent"))
            .expect("create Claude fixture tree");
        fs::create_dir_all(&profile).expect("create profile root");
        Self {
            temp,
            home,
            profile,
            transcript,
            admission: MemoryHostAdmission::default(),
        }
    }

    fn identity(&self) -> ClaudeSourceScanIdentity {
        identify_claude_source(&self.home.join(".claude/projects"), &self.transcript)
            .expect("Claude source identity")
    }

    fn source(&self, session_id: &str) -> ClaudeSource {
        ClaudeSource::with_home(&self.home).for_user_scope(Some(session_id.to_string()), Vec::new())
    }

    fn write_record(&self, content: &str, secret: &str) {
        let record = json!({
            "type": "user",
            "sessionId": self.transcript.file_stem().and_then(|value| value.to_str()),
            "uuid": "message-production-vertical",
            "timestamp": "2026-07-15T00:00:00Z",
            "cwd": self.temp.path(),
            "message": {
                "role": "user",
                "content": content,
                "secret_key": secret,
            }
        });
        fs::write(&self.transcript, format!("{record}\n"))
            .expect("write Claude observation fixture");
    }

    async fn ingest(
        &self,
        source: &ClaudeSource,
        max_new_bytes: Option<u64>,
        cancellation: ObservationCancellation,
    ) -> Result<ClaudeObservationIngestStats, ClaudeObservationIngestError> {
        ingest_source_with_observations_with_admission(
            source,
            &self.profile,
            ObservationScopeV1::Profile,
            &self.admission,
            max_new_bytes,
            cancellation,
        )
        .await
    }

    /// The identity, receipt, and cursor of every stored observation. The
    /// payload is left out: its Session fact names the transcript by design.
    fn authority_documents(&self) -> Vec<String> {
        self.admission
            .observations()
            .into_iter()
            .flat_map(|stored| {
                [
                    serde_json::to_string(stored.observation().identity()).unwrap(),
                    serde_json::to_string(stored.sanitization_receipt()).unwrap(),
                    serde_json::to_string(stored.committed_cursor()).unwrap(),
                ]
            })
            .collect()
    }

    fn matching_observation_count(&self, marker: &str) -> usize {
        self.admission
            .observations()
            .iter()
            .filter(|stored| stored.observation().payload().to_string().contains(marker))
            .count()
    }
}

fn observation_source(fixture: &Fixture) -> ObservationSourceIdentityV1 {
    let identity = fixture.identity();
    ObservationSourceIdentityV1::for_source(
        SessionId::new(identity.session_id).unwrap(),
        SessionId::new(identity.source_id).unwrap(),
    )
    .unwrap()
}

async fn assert_invalid_frame_preserves_observation_state(session_id: &str, frame: &[u8]) {
    let fixture = Fixture::new(session_id);
    fs::write(&fixture.transcript, frame).expect("write invalid Claude frame");
    let source_adapter = fixture.source(session_id);
    let source = observation_source(&fixture);
    let before = fixture.admission.observations();

    let stats = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .expect("invalid frame must defer without mutating observation state");

    assert_eq!(stats.observations_committed, 0);
    assert_eq!(stats.observation_duplicates, 0);
    assert_eq!(stats.cursor_advances, 0);
    assert_eq!(stats.projections_completed, 0);
    assert_eq!(stats.deferred_sources, 1);
    assert_eq!(stats.transcript, TranscriptIngestStats::default());
    assert_eq!(fixture.admission.observations(), before);
    assert!(
        fixture
            .admission
            .get_source_cursor(&source, &ObservationScopeV1::Profile)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(fixture.admission.pending_projection_count(), 0);
}

async fn assert_invalid_frame_is_covered(session_id: &str, frame: &[u8]) {
    let fixture = Fixture::new(session_id);
    fs::write(&fixture.transcript, frame).expect("write invalid Claude frame");
    let source_adapter = fixture.source(session_id);
    let source = observation_source(&fixture);

    let stats = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .expect("a complete invalid frame is covered, not deferred");
    assert_eq!(stats.observations_committed, 0);
    assert_eq!(stats.deferred_sources, 0, "{stats:?}");
    assert!(fixture.admission.observations().is_empty());
    let cursor = fixture
        .admission
        .get_source_cursor(&source, &ObservationScopeV1::Profile)
        .await
        .unwrap()
        .expect("coverage must advance past the invalid frame");
    assert_eq!(cursor.byte_offset(), u64::try_from(frame.len()).unwrap());

    let replay = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .expect("a covered source converges");
    assert_eq!(replay.deferred_sources, 0, "{replay:?}");
    assert_eq!(replay.observations_committed, 0);
}

/// A complete invalid suffix is covered past; a partial one is deferred at
/// the valid prefix until its writer finishes the line.
async fn assert_invalid_suffix_preserves_valid_prefix(
    session_id: &str,
    suffix: &[u8],
    suffix_covered: bool,
) {
    let fixture = Fixture::new(session_id);
    let marker = format!("valid prefix before {session_id}");
    let record = json!({
        "type": "user",
        "sessionId": session_id,
        "uuid": format!("message-{session_id}"),
        "timestamp": "2026-07-15T00:00:00Z",
        "cwd": fixture.temp.path(),
        "message": { "role": "user", "content": marker },
    });
    let mut bytes = format!("{record}\n").into_bytes();
    let suffix_start = u64::try_from(bytes.len()).unwrap();
    bytes.extend_from_slice(suffix);
    let (expected_deferred, expected_cursor) = if suffix_covered {
        (0, u64::try_from(bytes.len()).unwrap())
    } else {
        (1, suffix_start)
    };
    fs::write(&fixture.transcript, bytes).expect("write valid prefix and invalid suffix");

    let source_adapter = fixture.source(session_id);
    let source = observation_source(&fixture);
    let first = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .expect("valid prefix must commit before the invalid suffix");
    assert_eq!(first.observations_committed, 1);
    assert_eq!(first.transcript.messages_upserted, 1);
    assert_eq!(first.projections_completed, 1);
    assert_eq!(first.deferred_sources, expected_deferred);

    let source_cursor = fixture
        .admission
        .get_source_cursor(&source, &ObservationScopeV1::Profile)
        .await
        .unwrap()
        .expect("valid prefix source cursor");
    assert_eq!(source_cursor.byte_offset(), expected_cursor);
    let identity = fixture.identity();
    let cursor_path = identity.cursor_key.store_path();
    let transcript_cursor = fixture
        .admission
        .get_parse_offset(
            &ObservationScopeV1::Profile,
            cursor_path.to_string_lossy().as_ref(),
        )
        .await
        .unwrap()
        .unwrap_or_default();
    assert_eq!(
        transcript_cursor.byte_offset, 0,
        "observation ingestion must not advance the legacy V1 cursor"
    );
    assert_eq!(fixture.admission.observations().len(), 1);
    assert_eq!(fixture.matching_observation_count(&marker), 1);

    let committed = fixture.admission.observations();
    let retry = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .expect("invalid suffix retry");
    assert_eq!(retry.deferred_sources, expected_deferred);
    assert_eq!(retry.transcript, TranscriptIngestStats::default());
    assert_eq!(fixture.admission.observations(), committed);
}

#[tokio::test]
async fn production_vertical_persists_only_sanitized_payload_and_searchable_v1_row() {
    let session_id = "7f3e2a1b-9c4d-4e5f-a6b7-c8d9e0f1a2b3";
    let fixture = Fixture::new(session_id);
    fixture.write_record(
        "production vertical searchable",
        "never-persist-this-secret",
    );
    let source = fixture.source(session_id);
    assert_eq!(
        source
            .discover_transcript_paths(TranscriptDiscoveryBounds::default_walk())
            .paths,
        vec![fixture.transcript.clone()]
    );
    let (scheduled, deferred, rotating) =
        scheduled_source_paths(&fixture.admission, &ObservationScopeV1::Profile, &source)
            .await
            .unwrap();
    assert_eq!(scheduled, vec![fixture.transcript.clone()]);
    assert_eq!(deferred, 0);
    assert!(!rotating);
    let identity = fixture.identity();
    let scan = try_scan_claude_source_frames_with_resume(
        identity,
        StoredCursor::default(),
        Some(STRICT_JSONL_BATCH_BYTES),
        None,
        JsonlPrefixRecovery::rescan(),
        &crate::observation::ObservationCancellation::default(),
    )
    .unwrap()
    .unwrap();
    assert_eq!(scan.frames.len(), 1);

    let stats = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .expect("ingest production Claude observation");

    assert_eq!(stats.observations_committed, 1, "{stats:?}");
    assert_eq!(stats.transcript.sessions_upserted, 1);
    assert_eq!(stats.transcript.messages_upserted, 1);
    assert_eq!(stats.projections_completed, 1);
    assert_eq!(stats.deferred_sources, 0, "{stats:?}");
    assert!(
        fixture
            .admission
            .get_parse_offset(&ObservationScopeV1::Profile, CLAUDE_SOURCE_FRONTIER_KEY)
            .await
            .unwrap()
            .is_none(),
        "a fully covered source set does not need a durable scheduling frontier"
    );
    let observations = fixture.admission.observations();
    assert_eq!(observations.len(), 1);
    let payload = observations[0].observation().payload();
    let payload = payload.to_string();
    let root = fixture.temp.path().to_string_lossy().into_owned();
    // The payload is serialized JSON: match the path's escaped spelling,
    // which doubles the `\\` separators on Windows.
    let escaped = serde_json::to_string(&root).unwrap();
    let normalized = payload.replace(&escaped[1..escaped.len() - 1], "/fixture");
    let expected_transcript = serde_json::to_string(
        &fixture
            .temp
            .path()
            .join("home")
            .join(".claude")
            .join("projects")
            .join("project-scope")
            .join(format!("{session_id}.jsonl")),
    )
    .unwrap()
    .replace(&escaped[1..escaped.len() - 1], "/fixture");

    // The record embeds the temp directory as `cwd`, so its byte span (the
    // whole one-record file) depends on that path's length.
    let end = fs::metadata(&fixture.transcript).unwrap().len();
    assert_eq!(
        normalized,
        format!(
            r#"{{"evidence":{{"native_timestamp":1784073600,"ordering_domain":"file_bytes","range":{{"end":{end},"start":0}}}},"facts":[{{"kind":"session","location_path":"/fixture","location_provenance":"transcript_record","project_path":"/fixture","source":"claude_transcript","transcript_path":{expected_transcript}}},{{"content":"production vertical searchable","kind":"message","role":"user","timestamp":1784073600}}],"native_record_kind":"user","provider":"claude","relations":{{"message_id":"message-production-vertical","session_id":"7f3e2a1b-9c4d-4e5f-a6b7-c8d9e0f1a2b3"}},"stable_record_id":"message-production-vertical","version":1}}"#
        )
    );
    assert!(!payload.contains("never-persist-this-secret"));
    assert!(payload.contains("production vertical searchable"));
    let canonical_transcript = std::fs::canonicalize(&fixture.transcript).unwrap();
    let authority_json = fixture.authority_documents();
    assert_eq!(authority_json.len(), 3);
    assert!(
        authority_json.iter().all(|document| {
            !document.contains(canonical_transcript.to_string_lossy().as_ref())
        })
    );
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;

        let raw_path_hex = hex::encode(canonical_transcript.as_os_str().as_bytes());
        assert!(
            authority_json
                .iter()
                .all(|document| !document.contains(&raw_path_hex))
        );
    }
    let hits = fixture.matching_observation_count("production vertical searchable");
    assert_eq!(hits, 1);
    let cursor = fixture
        .admission
        .get_source_cursor(
            observations[0].observation().source(),
            &ObservationScopeV1::Profile,
        )
        .await
        .unwrap()
        .expect("durable observation cursor");
    assert_eq!(cursor.file_identity(), Some(scan.file_identity));
    assert_eq!(
        cursor.resume_fingerprint(),
        Some(scan.frames[0].resume_fingerprint)
    );

    let committed = fixture.admission.observations();
    let retry = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .expect("retry must resume from the observation cursor without a collision");
    assert_eq!(retry.transcript, TranscriptIngestStats::default());
    assert_eq!(retry.observations_committed, 0);
    assert_eq!(retry.observation_duplicates, 0);
    assert_eq!(retry.projections_completed, 0);
    assert_eq!(retry.projection_duplicates, 0);
    assert_eq!(retry.source_bytes_scanned, 0);
    assert_eq!(fixture.admission.observations(), committed);
    assert_eq!(
        fixture.matching_observation_count("production vertical searchable"),
        hits
    );
}

#[tokio::test]
async fn relocated_transcript_is_a_new_path_keyed_source_with_the_same_native_record() {
    let fixture = Fixture::new("relocated-native-session");
    fixture.write_record("relocated native observation", "relocation-secret");
    let source = fixture.source("relocated-native-session");

    let first = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(first.observations_committed, 1);
    let before = fixture.admission.observations();
    let before_id = before[0].observation().observation_id().clone();

    let relocated = fixture
        .home
        .join(".claude/projects/relocated-scope/relocated-native-session.jsonl");
    fs::create_dir_all(relocated.parent().unwrap()).unwrap();
    fs::copy(&fixture.transcript, &relocated).unwrap();
    fs::remove_file(&fixture.transcript).unwrap();

    let second = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(second.observations_committed, 1);
    let after = fixture.admission.observations();
    assert_eq!(after.len(), 2);
    assert_eq!(after[0].observation().observation_id(), &before_id);
    assert_ne!(
        after[1].observation().source(),
        after[0].observation().source()
    );
    assert_eq!(
        after[1].observation().identity().native_record_id(),
        after[0].observation().identity().native_record_id()
    );
}

#[tokio::test]
async fn registered_claude_ingest_api_routes_through_observation_authority() {
    let fixture = Fixture::new("legacy-api-session");
    fixture.write_record("legacy API searchable", "legacy-api-secret");
    let stats = crate::runtime::with_transcript_source_profile(
        tracedecay_runtime_core::config::ProfileRoot::under_home(fixture.home.clone()),
        crate::runtime::hosts::claude::ingest_user_sessions_with_admission(
            &fixture.profile,
            Some("legacy-api-session".to_string()),
            Vec::new(),
            &fixture.admission,
        ),
    )
    .await;

    assert_eq!(stats.messages_upserted, 1);
    let observations = fixture.admission.observations();
    assert_eq!(observations.len(), 1);
    assert!(
        !observations[0]
            .observation()
            .payload()
            .to_string()
            .contains("legacy-api-secret")
    );
}

#[tokio::test]
async fn deferred_sources_charge_work_without_pinning_the_round_robin_frontier() {
    let fixture = Fixture::new("partial-budget-session-0");
    let partial_bytes = usize::try_from(CLAUDE_HOOK_MAX_NEW_BYTES / 2).unwrap();
    for index in 0..2 {
        let transcript = fixture
            .home
            .join(".claude/projects/project-scope")
            .join(format!("partial-budget-session-{index}.jsonl"));
        fs::write(transcript, vec![b'x'; partial_bytes]).unwrap();
    }
    let ready = fixture
        .home
        .join(".claude/projects/project-scope")
        .join("partial-budget-session-2.jsonl");
    fs::write(
        ready,
        format!(
            "{}\n",
            json!({
                "type": "user",
                "sessionId": "partial-budget-session-2",
                "uuid": "partial-budget-ready-message",
                "timestamp": "2026-07-15T00:00:00Z",
                "cwd": fixture.temp.path(),
                "message": {"role": "user", "content": "ready after partial sources"}
            })
        ),
    )
    .unwrap();
    let source = ClaudeSource::with_home(&fixture.home).for_user_scope(None, Vec::new());

    let stats = fixture
        .ingest(
            &source,
            Some(CLAUDE_HOOK_MAX_NEW_BYTES),
            ObservationCancellation::default(),
        )
        .await
        .unwrap();

    assert_eq!(stats.observations_committed, 0);
    assert_eq!(stats.source_bytes_scanned, CLAUDE_HOOK_MAX_NEW_BYTES);
    assert_eq!(stats.deferred_sources, 3);

    let recovered = fixture
        .ingest(&source, Some(1), ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(recovered.observations_committed, 1);
    assert_eq!(recovered.transcript.messages_upserted, 1);
}

#[cfg(unix)]
#[tokio::test]
async fn bad_source_is_isolated_and_committed_projection_work_still_drains() {
    let fixture = Fixture::new("queued-before-bad-source");
    fixture.write_record("queued before bad source", "queued-secret");
    let seed_source = fixture.source("queued-before-bad-source");
    let scope = ObservationScopeV1::Profile;
    let cancellation = ObservationCancellation::default();
    let processing_context = SourceProcessingContext {
        admission: &fixture.admission,
        source_adapter: &seed_source,
        project_root: &fixture.profile,
        scope: &scope,
        cancellation: &cancellation,
    };
    let (seeded, _) = process_source(&processing_context, &fixture.transcript, None)
        .await
        .unwrap();
    assert_eq!(seeded.observations_committed, 1);
    assert_eq!(fixture.admission.pending_projection_count(), 1);

    let transcripts = fixture.transcript.parent().unwrap();
    fs::write(transcripts.join("!bad\nsource.jsonl"), b"{}\n").unwrap();
    fs::write(
        transcripts.join("zz-valid-after-bad.jsonl"),
        format!(
            "{}\n",
            json!({
                "type": "user",
                "sessionId": "zz-valid-after-bad",
                "uuid": "valid-after-bad-message",
                "timestamp": "2026-07-15T00:00:00Z",
                "cwd": fixture.temp.path(),
                "message": {"role": "user", "content": "valid after bad source"}
            })
        ),
    )
    .unwrap();
    let source = ClaudeSource::with_home(&fixture.home).for_user_scope(None, Vec::new());

    let error = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .expect_err("the isolated source failure remains visible");
    assert!(matches!(
        error,
        ClaudeObservationIngestError::Terminated { error, .. }
            if matches!(
                *error,
                ClaudeObservationIngestError::SourceFailures {
                    failed_sources: 1,
                    first_reason_code: "observation_domain_invalid",
                    first_retryable: false,
                }
            )
    ));
    assert_eq!(
        fixture.admission.pending_projection_count(),
        0,
        "projection queue must drain despite source error"
    );
    assert_eq!(
        fixture.admission.observations().len(),
        2,
        "later valid source and queued seed must project"
    );
}

#[tokio::test]
async fn recovery_advances_large_backlog_in_bounded_batches() {
    const FRAME_BYTES: usize = 128 * 1024;
    const FRAMES: u64 = 20;

    let fixture = Fixture::new("bounded-recovery-session");
    let frame = " ".repeat(FRAME_BYTES);
    let mut transcript = Vec::new();
    for _ in 0..FRAMES {
        transcript.extend_from_slice(frame.as_bytes());
        transcript.push(b'\n');
    }
    assert!(transcript.len() as u64 > CLAUDE_HOOK_MAX_NEW_BYTES);
    let transcript_len = transcript.len() as u64;
    fs::write(&fixture.transcript, transcript).unwrap();

    let source_adapter = fixture.source("bounded-recovery-session");
    let source = observation_source(&fixture);

    let first = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(first.observations_committed, 0);
    assert!(first.cursor_advances > 0);
    assert!(first.cursor_advances < FRAMES);
    assert_eq!(first.transcript, TranscriptIngestStats::default());
    assert_eq!(first.deferred_sources, 1);
    let first_cursor = fixture
        .admission
        .get_source_cursor(&source, &ObservationScopeV1::Profile)
        .await
        .unwrap()
        .unwrap();
    assert!(first_cursor.byte_offset() > 0);
    assert!(first_cursor.byte_offset() < transcript_len);

    let second = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(second.observations_committed, 0);
    assert!(second.cursor_advances > 0);
    assert_eq!(second.transcript, TranscriptIngestStats::default());
    assert_eq!(second.deferred_sources, 0);
    let final_cursor = fixture
        .admission
        .get_source_cursor(&source, &ObservationScopeV1::Profile)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(final_cursor.byte_offset(), transcript_len);
}

#[tokio::test]
async fn commit_before_ack_retry_projects_without_rescan_or_duplicate() {
    let fixture = Fixture::new("retry-session");
    fixture.write_record("retry backfill searchable", "retry-secret");
    let source_adapter = fixture.source("retry-session");
    let identity = fixture.identity();
    let mut scan = scan_claude_source_frames(identity.clone(), StoredCursor::default(), None)
        .expect("scan complete retry frame");
    source_adapter
        .retain_scoped_frames(&mut scan, &fixture.profile)
        .expect("retain profile-scoped retry frame");
    let source = ObservationSourceIdentityV1::for_source(
        SessionId::new(identity.session_id).unwrap(),
        SessionId::new(identity.source_id).unwrap(),
    )
    .unwrap();
    let capture = capture_frame(
        &fixture.admission,
        scan.frames.first_mut().expect("retry frame"),
        None,
        &FrameCaptureContext {
            source,
            scope: ObservationScopeV1::Profile,
            generation: ObservationSourceGenerationV1::new(scan.file_generation).unwrap(),
            file_identity: scan.file_identity,
            retention_class: RetentionClass::new(CLAUDE_TRANSCRIPT_RETENTION_CLASS).unwrap(),
            cancellation: ObservationCancellation::default(),
        },
    )
    .await
    .expect("commit observation before simulated lost acknowledgement");
    assert!(matches!(capture, FrameCaptureOutcome::Persisted(_)));

    let stats = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .expect("retry production coordinator");

    assert_eq!(stats.observations_committed, 0);
    assert_eq!(stats.observation_duplicates, 0);
    assert_eq!(stats.source_bytes_scanned, 0);
    assert_eq!(stats.transcript.messages_upserted, 1);
    assert_eq!(stats.projections_completed, 1);
    assert_eq!(fixture.admission.observations().len(), 1);
}

#[tokio::test]
async fn protected_source_identity_reuses_cursor_across_admission_handoff() {
    let raw_session_id = ["AKIA", "SYNTHETIC", "CANARY", "2"].concat();
    let fixture = Fixture::new(&raw_session_id);
    fixture.write_record("protected cursor restart", "restart-secret");
    let source_adapter = fixture.source(&raw_session_id);
    let identity = fixture.identity();
    assert_eq!(
        identity.session_id,
        "privacy.structural-id.v1.68601220e3bc942e864eafe44df7a85caa76222ef7e9ccc44d14a97ae18f705d"
    );
    assert_eq!(
        identity.stem_source_id,
        "tracedecay-claude-observation-source-v1-sha256-fce043c235cd4ccd0303909de0582e927b2edcbbeadb6585f95b5775084ea77d"
    );

    let first = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(first.observations_committed, 1);

    let reopened = fixture.admission.clone();
    let restarted_source = ClaudeSource::with_home(&fixture.home)
        .for_user_scope(Some(raw_session_id.clone()), Vec::new());
    let second = ingest_source_with_observations_with_admission(
        &restarted_source,
        &fixture.profile,
        ObservationScopeV1::Profile,
        &reopened,
        None,
        ObservationCancellation::default(),
    )
    .await
    .unwrap();
    assert_eq!(second.observations_committed, 0);
    assert_eq!(second.source_bytes_scanned, 0);

    let source = observation_source(&fixture);
    let cursor = reopened
        .get_source_cursor(&source, &ObservationScopeV1::Profile)
        .await
        .unwrap()
        .expect("reopened protected source cursor");
    assert!(cursor.byte_offset() > 0);
    let durable = serde_json::to_string(cursor.source()).unwrap();
    let relative = PathBuf::from("project-scope").join(format!("{raw_session_id}.jsonl"));
    let path_key = tracedecay_capture::claude::observation_path_source_id(
        &tracedecay_runtime_core::os_str_bytes::native_os_str_bytes(relative.as_os_str()),
    );
    assert_eq!(identity.source_id, path_key);
    assert_eq!(
        durable,
        format!(
            r#"{{"provider":"claude","session_id":"privacy.structural-id.v1.68601220e3bc942e864eafe44df7a85caa76222ef7e9ccc44d14a97ae18f705d","source_key":"{path_key}"}}"#
        )
    );
    assert!(!durable.contains(&raw_session_id));
}

#[tokio::test]
async fn complete_claude_pass_persists_host_provider_coverage() {
    let fixture = Fixture::new("coverage-session");
    fixture.write_record("coverage searchable", "coverage-secret");
    let source = fixture.source("coverage-session");
    let stats = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .expect("complete Claude pass");
    assert_eq!(stats.deferred_sources, 0);
    let coverage = fixture
        .admission
        .get_parse_offset(&ObservationScopeV1::Profile, "host-coverage://claude/v1")
        .await
        .unwrap()
        .expect("Claude coverage watermark");
    assert_eq!(coverage.file_id, 1);
}

#[tokio::test]
async fn partial_backlog_and_cancellation_never_advance_observation_state() {
    let fixture = Fixture::new("deferred-session");
    fs::write(&fixture.transcript, b"{\"type\":\"user\"").expect("write partial Claude frame");
    let source = fixture.source("deferred-session");

    let partial = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .expect("defer partial frame");
    assert_eq!(partial.observations_committed, 0);
    let backlog = fixture
        .ingest(&source, Some(1), ObservationCancellation::default())
        .await
        .expect("defer bounded backlog");
    assert_eq!(backlog.deferred_sources, 1);

    let cancellation = ObservationCancellation::default();
    cancellation.cancel();
    assert!(matches!(
        fixture.ingest(&source, None, cancellation).await,
        Err(ClaudeObservationIngestError::Application(
            ObservationApplicationError::Cancelled
        ))
    ));
    assert!(fixture.admission.observations().is_empty());
}

#[tokio::test]
async fn partial_frame_preserves_all_observation_state() {
    assert_invalid_frame_preserves_observation_state(
        "invalid-partial",
        br#"{"type":"user""#.as_slice(),
    )
    .await;
}

#[tokio::test]
async fn malformed_and_oversized_frames_are_covered_not_deferred() {
    let oversized = format!(
        "{{\"type\":\"user\",\"payload\":\"{}\"}}\n",
        "x".repeat(tracedecay_privacy::MAX_OBSERVATION_RECORD_BYTES)
    );
    for (session_id, frame) in [
        (
            "invalid-malformed",
            br#"{"type":"user",malformed}
"#
            .as_slice(),
        ),
        ("invalid-oversized", oversized.as_bytes()),
    ] {
        assert_invalid_frame_is_covered(session_id, frame).await;
    }
}

#[tokio::test]
async fn valid_prefix_commits_once_before_invalid_suffix_without_cursor_drift() {
    let oversized = format!(
        "{{\"type\":\"user\",\"payload\":\"{}\"}}\n",
        "x".repeat(tracedecay_privacy::MAX_OBSERVATION_RECORD_BYTES)
    );
    for (session_id, suffix, covered) in [
        (
            "prefix-malformed",
            br#"{"type":"user",malformed}
"#
            .as_slice(),
            true,
        ),
        ("prefix-partial", br#"{"type":"user""#.as_slice(), false),
        ("prefix-oversized", oversized.as_bytes(), true),
    ] {
        assert_invalid_suffix_preserves_valid_prefix(session_id, suffix, covered).await;
    }
}

#[tokio::test]
async fn claude_rotation_keeps_advancing_after_one_full_walk() {
    let fixture = Fixture::new("rotation-anchor");
    let project = fixture.transcript.parent().unwrap().to_path_buf();
    let total = MAX_CLAUDE_SOURCES_PER_PASS + 20;
    for index in 0..total {
        let session_id = format!("rotation-{index:03}");
        let record = json!({
            "type": "user",
            "sessionId": session_id,
            "uuid": format!("message-{index:03}"),
            "timestamp": "2026-07-15T00:00:00Z",
            "cwd": fixture.temp.path(),
            "message": {"role": "user", "content": format!("rotation {index}")}
        });
        fs::write(
            project.join(format!("{session_id}.jsonl")),
            format!("{record}\n"),
        )
        .unwrap();
    }
    let source = ClaudeSource::with_home(&fixture.home).for_user_scope(None, Vec::new());
    let frontier = || async {
        fixture
            .admission
            .get_parse_offset(&ObservationScopeV1::Profile, CLAUDE_SOURCE_FRONTIER_KEY)
            .await
            .unwrap()
            .map(|offset| offset.byte_offset)
    };
    let pass = MAX_CLAUDE_SOURCES_PER_PASS as u64;
    for expected in [pass, 2 * pass, 3 * pass] {
        fixture
            .ingest(&source, None, ObservationCancellation::default())
            .await
            .expect("rotation pass");
        assert_eq!(frontier().await, Some(expected));
    }
    let (scheduled, deferred, rotating) =
        scheduled_source_paths(&fixture.admission, &ObservationScopeV1::Profile, &source)
            .await
            .unwrap();
    assert!(rotating);
    assert_eq!(deferred, 0);
    let start = (3 * MAX_CLAUDE_SOURCES_PER_PASS) % total;
    assert_eq!(
        scheduled.first(),
        Some(&project.join(format!("rotation-{start:03}.jsonl"))),
        "the window after a full walk starts past the previous one"
    );
}

#[test]
fn claude_rotation_tail_stops_deferring_after_one_full_walk() {
    let total = MAX_CLAUDE_SOURCES_PER_PASS + 20;
    assert_eq!(claude_rotation_deferred(total, 0, false), 20);
    assert_eq!(
        claude_rotation_deferred(total, u64::try_from(total).unwrap(), false),
        0,
        "a frontier that has already visited every listed source is refresh, not a stall"
    );
    assert_eq!(
        claude_rotation_deferred(total, u64::try_from(total).unwrap(), true),
        1,
        "a walk that never listed the rest of the tree is still deferred"
    );
}

#[tokio::test]
async fn edited_middle_record_rescans_only_the_claude_bytes_after_the_edit() {
    let session_id = "edited-middle-session";
    let fixture = Fixture::new(session_id);
    let record = |uuid: &str, content: &str| {
        let record = json!({
            "type": "user",
            "sessionId": session_id,
            "uuid": uuid,
            "timestamp": "2026-07-15T00:00:00Z",
            "cwd": fixture.temp.path(),
            "message": {"role": "user", "content": content},
        });
        format!("{record}\n")
    };
    let lines = (0..40)
        .map(|index| {
            record(
                &format!("message-{index:04}"),
                &format!("original-{index:04}"),
            )
        })
        .collect::<Vec<_>>();
    let line_bytes = lines[0].len() as u64;
    assert!(lines.iter().all(|line| line.len() as u64 == line_bytes));
    fs::write(&fixture.transcript, lines.concat()).unwrap();
    spin_until_jsonl_change_settled(&fixture.transcript);
    let source_adapter = fixture.source(session_id);
    let source = observation_source(&fixture);

    let cold = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(cold.observations_committed, 40);
    assert_eq!(cold.source_bytes_scanned, 40 * line_bytes);

    let mut edited = lines;
    edited[20] = record("revised-0020", "replaced-0020");
    assert_eq!(edited[20].len() as u64, line_bytes);
    fs::write(&fixture.transcript, edited.concat()).unwrap();
    spin_until_jsonl_change_settled(&fixture.transcript);
    let rescan = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .unwrap();

    assert_eq!(
        rescan.source_bytes_scanned,
        20 * line_bytes,
        "only the edited record and those after it are framed again"
    );
    assert_eq!(rescan.observations_committed, 1);
    let retained = fixture
        .admission
        .non_durable_advances()
        .into_iter()
        .filter(|advance| advance.reason() == ObservationCoverageReason::RetainedPrefix)
        .map(|advance| advance.coverage().range())
        .collect::<Vec<_>>();
    assert_eq!(
        retained,
        [ObservationSourceRangeV1::new(0, 20 * line_bytes).unwrap()]
    );
    assert_eq!(fixture.admission.observations().len(), 41);
    assert_eq!(fixture.matching_observation_count("replaced-0020"), 1);
    let cursor = fixture
        .admission
        .get_source_cursor(&source, &ObservationScopeV1::Profile)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cursor.byte_offset(), 40 * line_bytes);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
async fn historical_ingest_commits_every_record_on_one_worker() {
    const SESSIONS: usize = 8;
    const RECORDS: usize = 24;
    let payload = "privacy-scan ".repeat(80);
    let fixture = Fixture::new("historical-base");
    for session in 0..SESSIONS {
        let session_id = format!("historical-session-{session:02}");
        let path = fixture
            .home
            .join(".claude/projects/project-scope")
            .join(format!("{session_id}.jsonl"));
        let mut body = String::new();
        for record in 0..RECORDS {
            let line = json!({
                "type": "user",
                "sessionId": session_id,
                "uuid": format!("historical-{session:02}-{record:02}"),
                "timestamp": "2026-07-15T00:00:00Z",
                "cwd": fixture.temp.path(),
                "message": {
                    "role": "user",
                    "content": format!("{payload} {session} {record}"),
                }
            });
            body.push_str(&line.to_string());
            body.push('\n');
        }
        fs::write(&path, body).expect("write historical transcript");
    }
    let source = ClaudeSource::with_home(&fixture.home).for_user_scope(None, Vec::new());
    let first = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(first.observations_committed, (SESSIONS * RECORDS) as u64);
    assert_eq!(fixture.admission.observations().len(), SESSIONS * RECORDS);

    let second = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(second.observations_committed, 0);
    assert_eq!(fixture.admission.observations().len(), SESSIONS * RECORDS);
}

#[tokio::test]
async fn same_stem_transcripts_in_two_projects_keep_separate_cursors() {
    let fixture = Fixture::new("shared-stem");
    let other = fixture
        .home
        .join(".claude/projects/other-project/shared-stem.jsonl");
    fs::create_dir_all(other.parent().unwrap()).unwrap();
    for (path, uuid) in [(&fixture.transcript, "first-copy"), (&other, "second-copy")] {
        let record = json!({
            "type": "user",
            "sessionId": "shared-stem",
            "uuid": uuid,
            "timestamp": "2026-07-15T00:00:00Z",
            "cwd": fixture.temp.path(),
            "message": {"role": "user", "content": format!("{uuid} body")}
        });
        fs::write(path, format!("{record}\n")).unwrap();
    }
    let source = fixture.source("shared-stem");

    let first = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .expect("first pass over two same-stem transcripts");
    assert_eq!(first.observations_committed, 2);

    let second = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .expect("an unchanged second pass must not fight over one cursor");
    assert_eq!(second.observations_committed, 0);
    assert_eq!(second.cursor_advances, 0);
    assert_eq!(second.source_bytes_scanned, 0);
    assert_eq!(fixture.admission.observations().len(), 2);
}

#[tokio::test]
async fn stem_keyed_transcript_keeps_its_key_and_a_same_stem_newcomer_gets_a_path_key() {
    let fixture = Fixture::new("stem-keyed");
    fixture.write_record("stem keyed body", "stem-secret");
    let source_adapter = fixture.source("stem-keyed");
    let identity = fixture.identity();
    let mut scan = scan_claude_source_frames(identity.clone(), StoredCursor::default(), None)
        .expect("scan stem-keyed frame");
    source_adapter
        .retain_scoped_frames(&mut scan, &fixture.profile)
        .expect("retain stem-keyed frame");
    let session_id = SessionId::new(identity.session_id.clone()).unwrap();
    let stem_source = ObservationSourceIdentityV1::for_source(
        session_id.clone(),
        SessionId::new(identity.stem_source_id.clone()).unwrap(),
    )
    .unwrap();
    let path_source = ObservationSourceIdentityV1::for_source(
        session_id,
        SessionId::new(identity.source_id.clone()).unwrap(),
    )
    .unwrap();
    let capture = capture_frame(
        &fixture.admission,
        scan.frames.first_mut().expect("stem-keyed frame"),
        None,
        &FrameCaptureContext {
            source: stem_source.clone(),
            scope: ObservationScopeV1::Profile,
            generation: ObservationSourceGenerationV1::new(scan.file_generation).unwrap(),
            file_identity: scan.file_identity,
            retention_class: RetentionClass::new(CLAUDE_TRANSCRIPT_RETENTION_CLASS).unwrap(),
            cancellation: ObservationCancellation::default(),
        },
    )
    .await
    .expect("commit under the stem key as a pre-path-key daemon did");
    assert!(matches!(capture, FrameCaptureOutcome::Persisted(_)));
    let stem_cursor = fixture
        .admission
        .get_source_cursor(&stem_source, &ObservationScopeV1::Profile)
        .await
        .unwrap();
    assert!(stem_cursor.is_some());

    let newcomer = fixture
        .home
        .join(".claude/projects/other-project/stem-keyed.jsonl");
    fs::create_dir_all(newcomer.parent().unwrap()).unwrap();
    fs::copy(&fixture.transcript, &newcomer).unwrap();
    let mut appended = fs::read_to_string(&newcomer).unwrap();
    appended.push_str(
        &json!({
            "type": "user",
            "sessionId": "stem-keyed",
            "uuid": "resumed-elsewhere",
            "timestamp": "2026-07-15T00:00:01Z",
            "cwd": fixture.temp.path(),
            "message": {"role": "user", "content": "resumed body"}
        })
        .to_string(),
    );
    appended.push('\n');
    fs::write(&newcomer, appended).unwrap();

    let first = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .expect("upgrade pass");
    assert_eq!(first.observations_committed, 2, "only the newcomer commits");
    let second = fixture
        .ingest(&source_adapter, None, ObservationCancellation::default())
        .await
        .expect("steady pass");
    assert_eq!(second.observations_committed, 0);
    assert_eq!(second.cursor_advances, 0);
    assert_eq!(second.source_bytes_scanned, 0);
    assert_eq!(fixture.admission.observations().len(), 3);

    assert_eq!(
        fixture
            .admission
            .get_source_cursor(&stem_source, &ObservationScopeV1::Profile)
            .await
            .unwrap(),
        stem_cursor,
        "the stem-keyed transcript keeps its cursor"
    );
    assert_eq!(
        fixture
            .admission
            .get_source_cursor(&path_source, &ObservationScopeV1::Profile)
            .await
            .unwrap(),
        None,
        "the stem-keyed transcript is never re-keyed"
    );
    let newcomer_identity =
        identify_claude_source(&fixture.home.join(".claude/projects"), &newcomer).unwrap();
    let newcomer_source = ObservationSourceIdentityV1::for_source(
        SessionId::new(newcomer_identity.session_id).unwrap(),
        SessionId::new(newcomer_identity.source_id).unwrap(),
    )
    .unwrap();
    assert!(
        fixture
            .admission
            .get_source_cursor(&newcomer_source, &ObservationScopeV1::Profile)
            .await
            .unwrap()
            .is_some(),
        "the same-stem copy owns a path-keyed cursor"
    );
}

#[tokio::test]
async fn adjacent_skips_commit_one_range_per_reason_and_resume_at_the_last_fingerprint() {
    let fixture = Fixture::new("mixed-coverage");
    fixture.write_record("between skips", "placeholder");
    let record = fs::read_to_string(&fixture.transcript).unwrap();
    let prefix = " \n\t\nbad\ninvalid\n";
    let transcript = format!("{prefix}{record}{}", "bad\n".repeat(128));
    fs::write(&fixture.transcript, &transcript).unwrap();
    let source = fixture.source("mixed-coverage");
    let first = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(first.observations_committed, 1);
    assert_eq!(first.cursor_advances, 3);
    let covered = fixture.admission.non_durable_advances();
    let ranges: Vec<_> = covered
        .iter()
        .map(|advance| {
            (
                advance.covered().start(),
                advance.covered().end(),
                advance.reason(),
            )
        })
        .collect();
    assert_eq!(
        ranges,
        [
            (0, 4, ObservationCoverageReason::BlankFrame),
            (
                4,
                prefix.len() as u64,
                ObservationCoverageReason::MalformedFrame
            ),
            (
                (prefix.len() + record.len()) as u64,
                transcript.len() as u64,
                ObservationCoverageReason::MalformedFrame
            ),
        ]
    );
    let scan =
        scan_claude_source_frames(fixture.identity(), StoredCursor::default(), None).unwrap();
    let end = scan
        .skipped_frames
        .iter()
        .max_by_key(|frame| frame.end_offset)
        .unwrap();
    assert_eq!(
        covered[2].next_cursor().resume_fingerprint(),
        Some(end.resume_fingerprint)
    );
    fs::write(&fixture.transcript, format!("{transcript} \n")).unwrap();
    let next = fixture
        .ingest(&source, None, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(next.source_bytes_scanned, 2);
    assert_eq!(next.cursor_advances, 1);
    assert_eq!(next.observation_duplicates, 0);
}

#[tokio::test]
async fn settled_sources_skip_cursor_reads_until_the_file_or_scope_changes() {
    use crate::runtime::hosts::codex::CodexDiscoveryHub;
    use crate::runtime::jsonl_observation_admission::install_test_shared_jsonl_preparation_authority;

    install_test_shared_jsonl_preparation_authority();
    let fixture = Fixture::new("settled");
    fixture.write_record("settled once", "placeholder");
    spin_until_jsonl_change_settled(&fixture.transcript);
    let hub = CodexDiscoveryHub::default();
    hub.register("reader", Some(&fixture.home));
    let source = fixture.source("settled");
    let pass = async |source: &ClaudeSource, cancellation: ObservationCancellation| {
        ingest_source_with_sweep(
            source,
            &fixture.profile,
            ObservationScopeV1::Profile,
            &fixture.admission,
            None,
            cancellation,
            &mut SourceSweep::new("claude", Some((&hub, "reader"))),
        )
        .await
    };
    assert_eq!(
        pass(&source, ObservationCancellation::default())
            .await
            .unwrap()
            .observations_committed,
        1
    );

    let probe = ObservationCancellation::default();
    fixture.admission.cancel_on_next_cursor_read(probe.clone());
    let idle = pass(&source, probe.clone()).await.unwrap();
    assert!(!probe.is_cancelled());
    assert_eq!(idle.source_bytes_scanned, 0);
    assert!(!idle.advanced_coverage());

    let enrolled = ClaudeSource::with_home(&fixture.home).for_user_scope(
        Some("settled".into()),
        vec![fixture.temp.path().to_path_buf()],
    );
    let error = pass(&enrolled, probe.clone()).await.unwrap_err();
    assert!(probe.is_cancelled() && error.is_typed_cancellation());

    let mut data = fs::read(&fixture.transcript).unwrap();
    data.extend_from_slice(b"oops\n");
    fs::write(&fixture.transcript, data).unwrap();
    spin_until_jsonl_change_settled(&fixture.transcript);
    let append = pass(&source, ObservationCancellation::default())
        .await
        .unwrap();
    assert_eq!(append.source_bytes_scanned, 5);
    assert_eq!(append.cursor_advances, 1);
    let probe = ObservationCancellation::default();
    fixture.admission.cancel_on_next_cursor_read(probe.clone());
    pass(&source, probe.clone()).await.unwrap();
    assert!(
        !probe.is_cancelled(),
        "an append settles at the absolute EOF"
    );
}

#[tokio::test]
async fn live_hook_can_commit_the_first_part_of_a_scanned_skip_run() {
    let fixture = Fixture::new("prefix-race");
    let adapter = fixture.source("prefix-race");
    fs::write(&fixture.transcript, "bad\nbad\nbad\n").unwrap();
    let cancellation = ObservationCancellation::default();
    let context = SourceProcessingContext {
        admission: &fixture.admission,
        source_adapter: &adapter,
        project_root: &fixture.profile,
        scope: &ObservationScopeV1::Profile,
        cancellation: &cancellation,
    };
    let SourcePreparation::Ready(prepared) = prepare_source(&context, &fixture.transcript, None)
        .await
        .unwrap()
    else {
        panic!("expected a ready source");
    };
    let mut peer = None;
    let mut stats = ClaudeObservationIngestStats::default();
    apply_skipped_run(
        &fixture.admission,
        &prepared.capture_context,
        &mut peer,
        &prepared.skipped[..1],
        &mut stats,
    )
    .await
    .unwrap();
    let mut stale = None;
    apply_skipped_run(
        &fixture.admission,
        &prepared.capture_context,
        &mut stale,
        &prepared.skipped,
        &mut stats,
    )
    .await
    .unwrap();
    assert_eq!(stale.unwrap().byte_offset(), 12);
    let advances = fixture.admission.non_durable_advances();
    assert_eq!(advances.len(), 2);
    assert_eq!(
        advances[1].covered(),
        ObservationSourceRangeV1::new(4, 12).unwrap()
    );
}
