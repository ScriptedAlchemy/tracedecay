//! The daemon-owned deterministic Context Scout intent pass through a spawned
//! daemon, real Claude Code hook commands, and an ingested session transcript.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tracedecay_contracts::context_scout::ContextScoutAddressV1;
use tracedecay_contracts::retrieval::StatusHookReplayV1;
use tracedecay_domain::configuration::{
    CONTEXT_SCOUT_SETTINGS_SETTING_KEY, ContextScoutConfigurationStateV1, ContextScoutIntentKindV1,
    ContextScoutIntentSettingsV1, ContextScoutSettingsV1, IntentWindowSettingsV1,
};
use tracedecay_policy::intent_catalog::suggestion_text;

use super::common::{
    apply_tracedecay_home_env, git_program, spawn_tracedecay_daemon_logged,
    tool_json_structured_content, tracedecay_bin, tracedecay_command_with_home,
};

const INTENT: ContextScoutIntentKindV1 = ContextScoutIntentKindV1::Search;
const PROJECT_ID: &str = "project.intent-pass-journey";
const ABSENT_SESSION: &str = "00000000-0000-4000-8000-00000000a001";
const ENABLED_SESSION: &str = "00000000-0000-4000-8000-00000000b001";
const WAIT: Duration = Duration::from_secs(180);

/// RFC 3339 UTC with millisecond precision, the timestamp Claude Code writes.
fn rfc3339(at: SystemTime) -> String {
    let millis = at.duration_since(UNIX_EPOCH).unwrap().as_millis();
    let secs = i64::try_from(millis / 1000).unwrap();
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        millis % 1000
    )
}

/// A Claude Code transcript whose newest turn contains an observed code search.
fn write_claude_transcript(home: &Path, project: &Path, session: &str) -> PathBuf {
    let dir = home.join(".claude/projects/-intent-pass-journey");
    std::fs::create_dir_all(&dir).unwrap();
    let now = SystemTime::now();
    let turns = [
        (
            "user",
            json!("We settled the retry budget in another session last week. What did we decide?"),
        ),
        (
            "assistant",
            json!([{"type": "text", "text": "That earlier conversation is not loaded here."}]),
        ),
        (
            "user",
            json!("Pull it up from that previous conversation before we change anything."),
        ),
        (
            "assistant",
            json!([{
                "type": "tool_use",
                "id": "toolu-session-search",
                "name": "Grep",
                "input": {"pattern": "retry budget"}
            }]),
        ),
    ];
    let lines = turns
        .iter()
        .enumerate()
        .map(|(index, (role, content))| {
            let age = Duration::from_secs(30 * u64::try_from(turns.len() - index).unwrap());
            json!({
                "type": role,
                "cwd": project.to_string_lossy(),
                "sessionId": session,
                "uuid": format!("{session}-{index}"),
                "parentUuid": index.checked_sub(1).map(|parent| format!("{session}-{parent}")),
                "timestamp": rfc3339(now - age),
                "message": {"role": role, "content": content},
            })
            .to_string()
        })
        .collect::<Vec<_>>()
        .join("\n");
    let path = dir.join(format!("{session}.jsonl"));
    std::fs::write(&path, format!("{lines}\n")).unwrap();
    path
}

fn run_hook(home: &Path, project: &Path, hook: &str, event: &Value) -> Output {
    let mut command = Command::new(tracedecay_bin());
    apply_tracedecay_home_env(&mut command, home);
    let mut child = command
        .arg(hook)
        .current_dir(project)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(event.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "`tracedecay {hook}`: {output:?}");
    output
}

/// The `additionalContext` a Claude Code hook hands its host.
fn hook_context(output: &Output) -> String {
    let response: Value = serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|error| panic!("hook stdout is JSON ({error}): {output:?}"));
    response["hookSpecificOutput"]["additionalContext"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn run_tool(home: &Path, project: &Path, name: &str, args: &Value) -> Value {
    let output = tracedecay_command_with_home(home)
        .current_dir(project)
        .args(["tool", name, "--json", "--args"])
        .arg(args.to_string())
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "`tracedecay tool {name}` failed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    tool_json_structured_content(&output.stdout)
}

fn delivery_evidence(home: &Path, project: &Path, contexts: &[String]) -> Value {
    let profile = home.join(".tracedecay");
    let enrolled = tracedecay_runtime_core::storage::resolve_persisted_layout(project, &profile)
        .unwrap()
        .expect("enrolled hook store")
        .data_root;
    let address = contexts
        .iter()
        .rev()
        .flat_map(|context| context.lines())
        .find_map(|line| {
            line.strip_prefix("TraceDecay Context Scout address for authorized operations: ")
                .and_then(|encoded| serde_json::from_str::<ContextScoutAddressV1>(encoded).ok())
        });
    let recent = address.map(|address| {
        run_tool(
            home,
            project,
            "tracedecay_context_scout_recent",
            &json!({"address": address, "limit": 8}),
        )
    });
    json!({
        "enrolled_hook_receipts": std::fs::read_to_string(enrolled.join("hook_analytics.jsonl"))
            .unwrap_or_default(),
        "profile_hook_receipts": std::fs::read_to_string(profile.join("hook_analytics.jsonl"))
            .unwrap_or_default(),
        "recent": recent,
    })
}

fn post_tool_use(project: &Path, session: &str, transcript: &Path) -> Value {
    json!({
        "session_id": session,
        "transcript_path": transcript,
        "cwd": project,
        "prompt_id": format!("prompt-{session}"),
        "permission_mode": "acceptEdits",
        "hook_event_name": "PostToolUse",
        "tool_name": "Bash",
        "tool_input": {"command": "git status"},
        "tool_response": {"stdout": "clean"},
        "tool_use_id": format!("toolu-{session}"),
        "duration_ms": 3,
    })
}

fn stop(project: &Path, session: &str, transcript: &Path) -> Value {
    json!({
        "session_id": session,
        "transcript_path": transcript,
        "cwd": project,
        "prompt_id": format!("prompt-{session}"),
        "permission_mode": "acceptEdits",
        "hook_event_name": "Stop",
        "stop_hook_active": false,
        "last_assistant_message": "Checked the working tree.",
        "background_tasks": [],
        "session_crons": [],
    })
}

fn enabled_settings() -> ContextScoutSettingsV1 {
    ContextScoutSettingsV1 {
        state: ContextScoutConfigurationStateV1::Active,
        intent: Some(ContextScoutIntentSettingsV1 {
            enabled: true,
            window: IntentWindowSettingsV1 {
                max_user_turns: 3,
                max_messages: 12,
                max_bytes: 16_384,
                max_age_secs: 3_600,
                freshen_budget_ms: 200,
            },
            action_fact_score_permille: 700,
            ttl_secs: 600,
            min_delivery_gap_secs: 0,
            prompt_lookup_deadline_ms: 200,
        }),
        ..ContextScoutSettingsV1::disabled()
    }
}

#[derive(Debug)]
struct HookWorkRecord {
    event_id: String,
    outcome: String,
}

/// Complete operator records for exactly one protected native session.
fn hook_work_records(
    log: &Path,
    session: &str,
    event: &str,
    outcome_field: &str,
) -> Vec<HookWorkRecord> {
    let protected = tracedecay_domain::canonical_text::encode_lowercase_hex(
        &tracedecay_agent_hosts::hooks::protected_native_session_id(session),
    );
    let session_field = format!(" protected_session_id={protected}");
    let event_field = format!("event={event} ");
    std::fs::read_to_string(log)
        .unwrap_or_default()
        .split_inclusive('\n')
        .filter(|line| {
            line.ends_with('\n') && line.contains(&event_field) && line.contains(&session_field)
        })
        .map(|line| HookWorkRecord {
            event_id: line
                .split_whitespace()
                .find_map(|field| field.strip_prefix("event_id="))
                .expect("work record carries its event identity")
                .to_owned(),
            outcome: line
                .split_whitespace()
                .find_map(|field| field.strip_prefix(outcome_field))
                .expect("work record carries its outcome")
                .to_owned(),
        })
        .collect()
}

/// Intent attempts for exactly one protected native session, in order.
fn intent_outcomes(log: &Path, session: &str) -> Vec<String> {
    hook_work_records(log, session, "context_scout_intent_work", "outcome=")
        .into_iter()
        .map(|record| record.outcome)
        .collect()
}

fn wait_for_tool_intent_settlement(log: &Path, session: &str, before: usize) -> usize {
    let mut tool_event_id = None;
    let mut settled_attempt_count = None;
    wait_for(
        "the tool boundary's mounted and durably completed intent",
        log,
        || {
            let records = hook_work_records(log, session, "context_scout_intent_work", "outcome=");
            let attempts = &records[before..];
            let Some(first) = attempts.first() else {
                return false;
            };
            let event_id = tool_event_id.get_or_insert_with(|| first.event_id.clone());
            assert!(
                attempts.iter().all(|attempt| attempt.event_id == *event_id),
                "automatic replay must retain the tool boundary's exact event: {attempts:?}"
            );
            // Unavailable leaves this envelope's producer work owed. Observe its
            // automatic replay without resubmitting a hook or extending WAIT.
            // Any policy refusal or suppression still fails this journey.
            assert!(
                attempts
                    .iter()
                    .all(|attempt| matches!(attempt.outcome.as_str(), "unavailable" | "mounted")),
                "the enabled tool boundary must mount rather than refuse its intent: {attempts:?}"
            );
            let mounted = attempts
                .iter()
                .filter(|attempt| attempt.outcome == "mounted")
                .count();
            assert!(
                mounted <= 1,
                "the tool intent mounts exactly once: {attempts:?}"
            );
            if mounted == 1 {
                assert_eq!(
                    attempts.last().map(|attempt| attempt.outcome.as_str()),
                    Some("mounted"),
                    "only unavailable attempts may precede the mounted terminal: {attempts:?}"
                );
            }
            let settlements =
                hook_work_records(log, session, "hook_v2_work_settled", "settlement=")
                    .into_iter()
                    .filter(|record| record.event_id == *event_id)
                    .collect::<Vec<_>>();
            assert!(
                settlements.len() <= 1
                    && settlements
                        .iter()
                        .all(|record| record.outcome == "completed"),
                "the mounted tool intent has one completed durable terminal: {settlements:?}"
            );
            if mounted == 1 && settlements.len() == 1 {
                settled_attempt_count = Some(records.len());
                true
            } else {
                false
            }
        },
    );
    settled_attempt_count.expect("the completed wait validated the tool attempt count")
}

fn wait_for(what: &str, log: &Path, ready: impl FnMut() -> bool) {
    wait_for_until(what, log, Instant::now() + WAIT, ready);
}

fn wait_for_until(what: &str, log: &Path, deadline: Instant, mut ready: impl FnMut() -> bool) {
    while !ready() {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {what}\ndaemon: {}",
            std::fs::read_to_string(log).unwrap_or_default(),
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn wait_for_hints(
    home: &Path,
    project: &Path,
    log: &Path,
    contexts: &[String],
    ready: impl Fn((i64, i64)) -> bool,
) {
    let deadline = Instant::now() + WAIT;
    loop {
        let counts = hint_counts(home, project, INTENT);
        if ready(counts) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out at (emitted, suppressed) {counts:?} after intent outcomes {:?}\ndaemon: {}\nhook receipts: {}",
            intent_outcomes(log, ENABLED_SESSION),
            std::fs::read_to_string(log).unwrap_or_default(),
            delivery_evidence(home, project, contexts),
        );
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// `(emitted, suppressed)` for one hint category, read through the analytics
/// tool, which reads the profile `analytics_events` hint settlement reads.
fn hint_counts(home: &Path, project: &Path, intent: ContextScoutIntentKindV1) -> (i64, i64) {
    let hints = run_tool(
        home,
        project,
        "tracedecay_analytics",
        &json!({"section": "hints", "format": "json"}),
    );
    hints["hints"]["by_category"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|row| row["category"] == intent.as_key())
        .map_or((0, 0), |row| {
            (
                row["emitted"].as_i64().unwrap_or(0),
                row["suppressed"].as_i64().unwrap_or(0),
            )
        })
}

fn ingested_messages(home: &Path, project: &Path, session: &str) -> i64 {
    let status = run_tool(
        home,
        project,
        "tracedecay_lcm_status",
        &json!({"provider": "claude", "session_id": session, "format": "json"}),
    );
    status
        .pointer("/outcome/value/payload/lcm/raw_message_count")
        .and_then(Value::as_i64)
        .unwrap_or(0)
}

fn git_fixture(project: &Path) {
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(
        project.join("src/lib.rs"),
        "pub fn retry_budget() -> u32 { 3 }\n",
    )
    .unwrap();
    for args in [
        &["init", "-q", "-b", "main"][..],
        &["config", "user.email", "test@tracedecay.dev"][..],
        &["config", "user.name", "TraceDecay Test"][..],
        &["add", "."][..],
        &["commit", "-q", "-m", "fixture"][..],
    ] {
        assert!(
            Command::new(git_program())
                .args(args)
                .current_dir(project)
                .status()
                .unwrap()
                .success()
        );
    }
    assert!(
        tracedecay_runtime_core::storage::write_repository_identity_marker(project, PROJECT_ID)
            .unwrap()
    );
}

#[test]
fn claude_stop_delivers_the_deterministic_intent_from_the_tool_boundary() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let project = home.join("project");
    git_fixture(&project);
    let absent_transcript = write_claude_transcript(home, &project, ABSENT_SESSION);
    let enabled_transcript = write_claude_transcript(home, &project, ENABLED_SESSION);
    let log = home.join("daemon.log");
    let _daemon = spawn_tracedecay_daemon_logged(home, &log, |_command| {});
    assert!(
        tracedecay_command_with_home(home)
            .arg("init")
            .current_dir(&project)
            .status()
            .unwrap()
            .success(),
        "tracedecay init enrolls the project"
    );
    run_tool(
        home,
        &project,
        "tracedecay_status",
        &json!({"wait_for": {"state": "ready", "timeout_ms": 90_000}}),
    );
    wait_for(
        "the advisory owner that runs hook work to mount",
        &log,
        || {
            std::fs::read_to_string(&log)
                .unwrap_or_default()
                .lines()
                .any(|line| {
                    line.contains("event=advisory_deferred_attempt ")
                        && line.contains(" phase=mounted ")
                })
        },
    );
    wait_for("both Claude transcripts to be ingested", &log, || {
        ingested_messages(home, &project, ABSENT_SESSION) == 4
            && ingested_messages(home, &project, ENABLED_SESSION) == 4
    });

    run_hook(
        home,
        &project,
        "hook-claude-post-tool-use",
        &post_tool_use(&project, ABSENT_SESSION, &absent_transcript),
    );
    wait_for("the absent-block tool boundary's intent pass", &log, || {
        !intent_outcomes(&log, ABSENT_SESSION).is_empty()
    });
    let absent_stop = hook_context(&run_hook(
        home,
        &project,
        "hook-stop",
        &stop(&project, ABSENT_SESSION, &absent_transcript),
    ));
    wait_for("the absent-block stop boundary's intent pass", &log, || {
        intent_outcomes(&log, ABSENT_SESSION).len() >= 2
    });
    assert!(
        intent_outcomes(&log, ABSENT_SESSION)
            .iter()
            .all(|outcome| outcome == "disabled"),
        "without an intent block every intent pass ends disabled: {:?}",
        intent_outcomes(&log, ABSENT_SESSION)
    );
    assert!(
        !absent_stop.contains(&suggestion_text(INTENT)),
        "without an intent block the stop boundary delivers no intent suggestion: {absent_stop}"
    );
    assert_eq!(
        hint_counts(home, &project, INTENT),
        (0, 0),
        "without an intent block no intent hint is recorded"
    );

    let current = run_tool(
        home,
        &project,
        "tracedecay_configuration_get",
        &json!({"key": CONTEXT_SCOUT_SETTINGS_SETTING_KEY}),
    );
    let revision = current
        .pointer("/outcome/value/payload/revision_id")
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("configuration revision: {current}"))
        .to_owned();
    let receipt = run_tool(
        home,
        &project,
        "tracedecay_configuration_set",
        &json!({
            "layer": {"kind": "project", "project_id": PROJECT_ID},
            "key": CONTEXT_SCOUT_SETTINGS_SETTING_KEY,
            "value": {"kind": "context_scout_settings", "value": enabled_settings()},
            "expected_revision": revision,
            "idempotency_key": "configuration.idempotency.intent-pass-journey",
        }),
    );
    assert_eq!(
        receipt["outcome"]["outcome"], "effect",
        "the enabled intent block commits through the configuration surface: {receipt}"
    );

    let before = intent_outcomes(&log, ENABLED_SESSION).len();
    run_hook(
        home,
        &project,
        "hook-claude-post-tool-use",
        &post_tool_use(&project, ENABLED_SESSION, &enabled_transcript),
    );
    let after_tool = wait_for_tool_intent_settlement(&log, ENABLED_SESSION, before);

    let stop_event = stop(&project, ENABLED_SESSION, &enabled_transcript);
    let delivers = |context: &String| context.contains(&suggestion_text(INTENT));
    let delivery_deadline = Instant::now() + WAIT;
    let first_stop = run_hook(home, &project, "hook-stop", &stop_event);
    let mut stop_contexts = vec![hook_context(&first_stop)];
    let mut stop_outputs = vec![first_stop];
    while !stop_contexts.last().is_some_and(delivers) {
        let evidence = delivery_evidence(home, &project, &stop_contexts);
        let completions = evidence["enrolled_hook_receipts"]
            .as_str()
            .expect("enrolled hook receipts")
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).expect("valid hook receipt"))
            .filter(|receipt| {
                receipt["event"] == "hook_completed"
                    && receipt["hook_name"] == "Stop"
                    && receipt["session_id"] == ENABLED_SESSION
            })
            .collect::<Vec<_>>();
        assert_eq!(
            completions.len(),
            stop_outputs.len(),
            "each stop attempt must have a completed receipt: {evidence}"
        );
        let completion = completions.last().expect("completed stop attempt");
        assert!(
            completion["disposition"]["status"] == "accepted_for_replay"
                && completion["disposition"]["retryable"] == true,
            "only a retained, retryable stop may be retried without guidance: {evidence}"
        );
        // Draining the replay spool only admits the producer; it does not
        // settle that producer's work. Wait for this exact Stop's durable
        // terminal before asking the host to collect its retained guidance,
        // so the retry cannot start a second best-effort intent companion.
        // Spend one overall wait budget across all attempts.
        wait_for_until(
            "the timed-out stop callback's producer and replay to settle",
            &log,
            delivery_deadline,
            || {
                let records = hook_work_records(
                    &log,
                    ENABLED_SESSION,
                    "context_scout_intent_work",
                    "outcome=",
                );
                let attempts = &records[after_tool..];
                let Some(first) = attempts.first() else {
                    return false;
                };
                assert!(
                    attempts
                        .iter()
                        .all(|attempt| attempt.event_id == first.event_id),
                    "Stop replay retains the exact admitted event: {attempts:?}"
                );
                let settlements =
                    hook_work_records(&log, ENABLED_SESSION, "hook_v2_work_settled", "settlement=")
                        .into_iter()
                        .filter(|record| record.event_id == first.event_id)
                        .collect::<Vec<_>>();
                assert!(
                    settlements.len() <= 1
                        && settlements
                            .iter()
                            .all(|record| record.outcome == "completed"),
                    "the retained Stop has one completed durable terminal: {settlements:?}"
                );
                let status = run_tool(home, &project, "tracedecay_status", &json!({}));
                let replay: StatusHookReplayV1 =
                    serde_json::from_value(status["hook_replay"].clone())
                        .unwrap_or_else(|error| panic!("hook replay status ({error}): {status}"));
                replay == StatusHookReplayV1::Drained && settlements.len() == 1
            },
        );
        assert!(
            Instant::now() < delivery_deadline,
            "the retained stop must deliver within the journey budget: {evidence}\ndaemon: {}\nlatest hook stderr: {}",
            std::fs::read_to_string(&log).unwrap_or_default(),
            String::from_utf8_lossy(&stop_outputs.last().expect("completed stop attempt").stderr),
        );
        let next_stop = run_hook(home, &project, "hook-stop", &stop_event);
        stop_contexts.push(hook_context(&next_stop));
        stop_outputs.push(next_stop);
    }
    assert!(
        stop_contexts.last().is_some_and(delivers),
        "the stop boundary, or the host's retry of it past the admission ack budget, delivers \
         the search suggestion: {stop_contexts:?}\noutputs: {:?}\ndaemon: {}\nhook receipts: {}",
        stop_outputs
            .iter()
            .map(|output| (
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            ))
            .collect::<Vec<_>>(),
        std::fs::read_to_string(&log).unwrap_or_default(),
        delivery_evidence(home, &project, &stop_contexts),
    );
    assert_eq!(
        stop_contexts
            .iter()
            .filter(|context| delivers(context))
            .count(),
        1
    );
    wait_for_hints(
        home,
        &project,
        &log,
        &stop_contexts,
        |(emitted, suppressed)| emitted == 1 && suppressed >= 1,
    );
    let after_mount = intent_outcomes(&log, ENABLED_SESSION)[after_tool..].to_vec();
    // Retained stop attempts may truthfully finish unavailable before their
    // replay succeeds. The retry loop above already requires an explicit
    // retryable receipt for every repeated stop; the settled pass must still
    // suppress the delivered suggestion.
    assert_eq!(
        after_mount.last().map(String::as_str),
        Some("suppressed"),
        "the settled stop intent pass must suppress its delivered suggestion: {after_mount:?}\ndaemon: {}",
        std::fs::read_to_string(&log).unwrap_or_default(),
    );
    assert!(
        after_mount.iter().all(|outcome| {
            outcome == "suppressed" || (outcome == "unavailable" && stop_outputs.len() > 1)
        }),
        "only a stop with verified retryable admission may recover from unavailable before \
         suppressing the delivered suggestion: {after_mount:?}"
    );
    assert_eq!(
        hint_counts(home, &project, INTENT).0,
        1,
        "the session receives the suggestion exactly once"
    );
    let duplicate = run_hook(home, &project, "hook-stop", &stop_event);
    assert!(
        !delivers(&hook_context(&duplicate)),
        "a completed retry delivers no second suggestion: {duplicate:?}"
    );
    assert_eq!(hint_counts(home, &project, INTENT).0, 1);
}
