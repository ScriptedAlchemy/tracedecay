use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde_json::json;
use tracedecay_domain::{ObservationScopeV1, ProjectId};
use tracedecay_runtime_core::config::ProfileRoot;

use crate::admission::test_support::MemoryHostAdmission;
use crate::observation::ObservationCancellation;
use crate::runtime::SessionProvider;
use crate::runtime::hosts::codex::CodexDiscoveryHub;
use crate::runtime::ingest::project_provider::ProjectProviderRun;
use crate::runtime::jsonl_observation_admission::install_test_shared_jsonl_preparation_authority;
use crate::runtime::source::spin_until_jsonl_change_settled;

use super::project::with_transcript_source_profile;
use super::quarantine_contract::{
    admitted_sessions, assert_refused_source_contract, refuse_session,
};

fn write_rollout(home: &Path, project: &Path, name: &str, message: &str) -> PathBuf {
    let dir = home.join(".codex/sessions/2026/09/28");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("rollout-{name}.jsonl"));
    let body = format!(
        "{}\n{}\n",
        json!({
            "timestamp": "2026-09-28T00:00:00.000Z",
            "type": "session_meta",
            "payload": {"id": name, "cwd": project}
        }),
        json!({
            "timestamp": "2026-09-28T00:00:01.000Z",
            "type": "event_msg",
            "payload": {"type": "agent_message", "message": message}
        })
    );
    let staged = path.with_extension("tmp");
    std::fs::write(&staged, body).unwrap();
    std::fs::rename(&staged, &path).unwrap();
    spin_until_jsonl_change_settled(&path);
    path
}

/// A small byte grant forces the same discovery page to be delivered many
/// times. Scale the isolated corpus with TRACEDECAY_TEST_ROLLOUTS for profiling.
#[tokio::test]
async fn bounded_rollout_catch_up_reaches_idle_and_captures_a_late_append_once() {
    install_test_shared_jsonl_preparation_authority();
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let project = home.join("project");
    std::fs::create_dir_all(&project).unwrap();
    let count = std::env::var("TRACEDECAY_TEST_ROLLOUTS")
        .map(|value| value.parse::<usize>().unwrap())
        .unwrap_or(32);
    assert!(count >= 16);
    let paths: Vec<_> = (0..count)
        .map(|index| write_rollout(&home, &project, &format!("session-{index:06}"), "turn"))
        .collect();
    let grant = paths[0].metadata().unwrap().len() * 8;
    let hub = CodexDiscoveryHub::default();
    hub.register("project", Some(&home));
    let project_id = ProjectId::new("project-codex-backlog").unwrap();
    let scope = ObservationScopeV1::Project {
        project_id: project_id.clone(),
    };
    let admission = MemoryHostAdmission::default();
    let cancellation = ObservationCancellation::default();
    let run = || {
        let provider = ProjectProviderRun {
            project_root: &project,
            project_id: &project_id,
            facade: &admission,
            scope: &scope,
            candidate: SessionProvider::Codex,
            max_new_bytes: grant,
            cancellation: &cancellation,
            codex_discovery: Some((&hub, "project")),
        };
        with_transcript_source_profile(ProfileRoot::under_home(&home), provider.run_codex())
    };

    let start = Instant::now();
    let mut passes = 0;
    let mut bytes = 0;
    loop {
        let result = run().await;
        assert!(result.failures.is_empty(), "{:?}", result.failures);
        assert!(result.bytes_consumed <= grant);
        bytes += result.bytes_consumed;
        passes += 1;
        if result.deferred_units == 0 {
            break;
        }
        assert!(passes <= count, "bounded history did not converge");
    }
    let backlog = start.elapsed();
    assert!(passes > 1);
    assert_eq!(admitted_sessions(&admission).len(), count);
    let calls = admission.capture_call_counts();
    let observations = admission.observations().len();
    assert_eq!(observations, count * 2);
    let idle_start = Instant::now();
    for _ in 0..8 {
        let idle = run().await;
        assert!(idle.failures.is_empty(), "{:?}", idle.failures);
        assert_eq!(idle.bytes_consumed, 0);
    }
    let idle = idle_start.elapsed();
    assert_eq!(admission.capture_call_counts(), calls);

    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&paths[0])
        .unwrap();
    writeln!(
        file,
        "{}",
        json!({
            "timestamp": "2026-09-28T00:00:02.000Z",
            "type": "event_msg",
            "payload": {"type": "agent_message", "message": "appended"}
        })
    )
    .unwrap();
    drop(file);
    spin_until_jsonl_change_settled(&paths[0]);
    let append_start = Instant::now();
    for _ in 0..64 {
        let result = run().await;
        assert!(result.failures.is_empty(), "{:?}", result.failures);
        if admission.observations().len() > observations {
            break;
        }
    }
    let append = append_start.elapsed();
    assert!(run().await.failures.is_empty());
    assert_eq!(admission.observations().len(), observations + 1);
    println!(
        "rollouts={count} passes={passes} bytes={bytes} observations={observations} backlog_us={} idle_8_us={} append_us={}",
        backlog.as_micros(),
        idle.as_micros(),
        append.as_micros(),
    );
}

#[tokio::test]
async fn codex_keeps_the_refused_source_contract() {
    install_test_shared_jsonl_preparation_authority();
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().canonicalize().unwrap();
    let project = home.join("project");
    std::fs::create_dir_all(&project).unwrap();
    write_rollout(&home, &project, "refused", "first turn");
    write_rollout(&home, &project, "healthy", "first turn");
    let hub = CodexDiscoveryHub::default();
    hub.register("project", Some(&home));
    let project_id = ProjectId::new("project-codex-refused-source").unwrap();
    let scope = ObservationScopeV1::Project {
        project_id: project_id.clone(),
    };
    let admission = MemoryHostAdmission::default();
    refuse_session(&admission, "refused");
    let cancellation = ObservationCancellation::default();

    assert_refused_source_contract(
        &admission,
        "healthy",
        || {
            let run = ProjectProviderRun {
                project_root: &project,
                project_id: &project_id,
                facade: &admission,
                scope: &scope,
                candidate: SessionProvider::Codex,
                max_new_bytes: u64::MAX,
                cancellation: &cancellation,
                codex_discovery: Some((&hub, "project")),
            };
            with_transcript_source_profile(ProfileRoot::under_home(home.clone()), async move {
                run.run().await.outcome
            })
        },
        || {
            write_rollout(&home, &project, "refused", "rewritten turn");
        },
    )
    .await;
}
