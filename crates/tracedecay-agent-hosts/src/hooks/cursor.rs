//! Cursor hook handlers: subagent/tool-use steering, transcript ingest,
//! post-edit / post-shell daemon notifications, and session lifecycle
//! context.
//!
//! Cursor expects Cursor-shaped stdout, separate from Claude, Codex, and Kiro.

use std::path::{Path, PathBuf};
use std::time::Instant;

use serde_json::Value;

use crate::ports::hook_runtime::HookRuntimeV1;
use tracedecay_runtime_core::config::ProfileRoot;

use super::post_tool_use::{captured_tool_output, trusted_tool_failure};
use super::tool_hints::{ToolHint, ToolHintInput, decide_hint};
use super::{
    deduped_project_hint_with_id, event_session_id, format_tool_hint, mint_hint_id,
    read_hook_event, record_hint_analytics, record_hook_invoked_parsed, text_field,
};
use tracedecay_domain::HostIntegrationIdV1;

/// Largest transcript tail a low-priority Cursor catch-up hook will read.
/// Oversized backlogs stay queued instead of blocking hook execution.
pub const CURSOR_CATCH_UP_INGEST_MAX_BYTES: u64 =
    tracedecay_sessions::runtime::SESSION_TRANSCRIPT_STALLED_INGEST_WARNING_BYTES;
fn paths_same(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

const CURSOR_FILE_PATH_FIELDS: &[&str] = &[
    "file_path",
    "filePath",
    "path",
    "target_file",
    "targetFile",
    "relative_workspace_path",
    "relativeWorkspacePath",
];

/// Cursor `postToolUse` hook handler.
///
/// Emits soft `additional_context` hints steering exploration tools (Grep,
/// Glob, Read, semantic search, shell `rg`) toward tracedecay MCP tools.
/// Registered on `postToolUse` rather than `preToolUse` because Cursor's
/// documented `preToolUse` output schema has no context-injection field,
/// `additional_context` is only honored on `postToolUse`. The hook runs
/// unmatched (the docs enumerate no matcher value for Cursor's semantic
/// search tool) and irrelevant tools fail open with no output. Each hint
/// category is emitted at most once per session via
/// [`super::tool_hints::ToolHintDedupe`] persisted under `.tracedecay/`.
#[tracing::instrument(name = "hosts.hooks.cursor.post_tool_use", level = "trace", skip_all)]
pub async fn hook_cursor_post_tool_use(runtime: &HookRuntimeV1) -> i32 {
    let event = read_hook_event!(
        runtime,
        tracedecay_domain::NativeHostIdentityV1::CursorDesktop,
        "postToolUse"
    );
    let parsed = serde_json::from_str::<Value>(&event).unwrap_or(Value::Null);
    let root = cursor_project_root_from_parsed_event_with_identity(runtime, &parsed).await;
    let _hook_telemetry = record_hook_invoked_parsed(
        runtime,
        root.as_deref(),
        HostIntegrationIdV1::Cursor,
        "postToolUse",
        &event,
        &parsed,
    );
    if let Some(decision) =
        cursor_post_tool_use_decision(&runtime.profile, root.as_deref(), &parsed)
        && !super::write_hook_output(
            &runtime.profile,
            root.as_deref(),
            tracedecay_domain::NativeHostIdentityV1::CursorDesktop,
            &event,
            &decision,
        )
        .await
    {
        return 1;
    }
    0
}

#[tracing::instrument(name = "hosts.hooks.cursor.session_start", level = "trace", skip_all)]
pub async fn hook_cursor_session_start(runtime: &HookRuntimeV1) -> i32 {
    let started = Instant::now();
    let event = read_hook_event!(
        runtime,
        tracedecay_domain::NativeHostIdentityV1::CursorDesktop,
        "sessionStart"
    );
    let (root, output) = cursor_session_start_response(runtime, &event, started).await;
    if !super::write_hook_output(
        &runtime.profile,
        root.as_deref(),
        tracedecay_domain::NativeHostIdentityV1::CursorDesktop,
        &event,
        &output,
    )
    .await
    {
        return 1;
    }
    0
}

/// Returns the identity-resolved root alongside the response so the handler
/// does not repeat the registry-probing resolution for output delivery.
async fn cursor_session_start_response(
    runtime: &HookRuntimeV1,
    event: &str,
    started: Instant,
) -> (Option<PathBuf>, String) {
    let parsed = serde_json::from_str::<Value>(event).unwrap_or(Value::Null);
    let root = cursor_project_root_from_parsed_event_with_identity(runtime, &parsed).await;
    let hook_telemetry = record_hook_invoked_parsed(
        runtime,
        root.as_deref(),
        HostIntegrationIdV1::Cursor,
        "sessionStart",
        event,
        &parsed,
    );
    let guidance = super::dispatch::dispatch_for_scope(
        runtime,
        tracedecay_domain::NativeHostIdentityV1::CursorDesktop,
        event,
        root.as_deref(),
        Some(&hook_telemetry),
        started,
    )
    .await
    .into_recorded_guidance(&hook_telemetry)
    .flatten();
    // Cursor carries the skill mandate in its always-applied rule, which it
    // loads reliably; its sessionStart context is best-effort.
    let output = cursor_session_start_json(root.as_deref(), guidance.as_deref().unwrap_or(""));
    (root, output)
}

fn format_cursor_post_tool_use_decision(hint: &ToolHint) -> String {
    serde_json::json!({
        "additional_context": format_tool_hint(hint),
    })
    .to_string()
}

fn cursor_post_tool_use_decision(
    profile: &ProfileRoot,
    root: Option<&Path>,
    parsed: &Value,
) -> Option<String> {
    let hint = decide_hint(&cursor_tool_hint_input(parsed))?;
    let session_id = event_session_id(parsed);
    let hint_id = mint_hint_id();
    let record = |event| {
        record_hint_analytics(
            profile.data_dir(),
            root,
            event,
            HostIntegrationIdV1::Cursor,
            session_id.as_deref(),
            &hint_id,
            &hint,
        );
    };
    record("hint_candidate");
    let Some(root) = root else {
        record("dropped_no_root");
        return None;
    };
    // The repository marker is shared across profiles. Only suggest tools
    // when this profile has a graph for the discovered checkout.
    if super::store_layout::enrolled_layout(profile.data_dir(), root)
        .is_none_or(|layout| !layout.graph_db_path.is_file())
    {
        record("suppressed_uninitialized");
        return None;
    }
    let hint = deduped_project_hint_with_id(
        profile,
        Some(root),
        HostIntegrationIdV1::Cursor,
        session_id,
        &hint_id,
        hint,
    )?;
    Some(format_cursor_post_tool_use_decision(&hint))
}

pub fn cursor_project_root_from_event(profile: &ProfileRoot, event_json: &str) -> Option<PathBuf> {
    let parsed: Value = serde_json::from_str(event_json).ok()?;
    cursor_project_root_from_parsed_event(profile, &parsed)
}

pub(super) fn cursor_project_root_from_parsed_event(
    profile: &ProfileRoot,
    parsed: &Value,
) -> Option<PathBuf> {
    let resolved = cursor_hook_root_candidates(parsed)
        .into_iter()
        .find_map(|candidate| profile.discover_project_root(&candidate));
    let cwd_root = cursor_hook_cwd(parsed)
        .as_deref()
        .and_then(|cwd| profile.discover_project_root(cwd));
    match (cwd_root, resolved) {
        // Prefer the root derived from cwd when available; this avoids routing
        // a root-B event into root A just because workspace_roots listed A first.
        (Some(cwd_root), Some(resolved)) if !paths_same(&cwd_root, &resolved) => Some(cwd_root),
        (Some(cwd_root), None) => Some(cwd_root),
        (_, other) => other,
    }
}

#[tracing::instrument(name = "hosts.hooks.cursor.resolve_root", level = "trace", skip_all)]
async fn cursor_project_root_from_parsed_event_with_identity(
    runtime: &HookRuntimeV1,
    parsed: &Value,
) -> Option<PathBuf> {
    let mut resolved = None;
    for candidate in cursor_hook_root_candidates(parsed) {
        if let Some(root) = (runtime.project_root_resolver)(&runtime.profile, &candidate).await {
            resolved = Some(root);
            break;
        }
    }
    let cwd_root = match cursor_hook_cwd(parsed) {
        Some(cwd) => (runtime.project_root_resolver)(&runtime.profile, &cwd).await,
        None => None,
    };
    match (cwd_root, resolved) {
        (Some(cwd_root), Some(resolved)) if !paths_same(&cwd_root, &resolved) => Some(cwd_root),
        (Some(cwd_root), None) => Some(cwd_root),
        (_, other) => other,
    }
}

fn cursor_hook_root_candidates(event: &Value) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let mut push_unique = |candidate: PathBuf| {
        if !candidates.iter().any(|seen| seen == &candidate) {
            candidates.push(candidate);
        }
    };
    if let Some(cwd) = cursor_hook_cwd(event) {
        push_unique(cwd);
    }
    if let Ok(project_root) = std::env::var("TRACEDECAY_PROJECT_ROOT") {
        push_unique(PathBuf::from(project_root));
    }
    if let Some(file_path) = event
        .get("file_path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let path = Path::new(file_path);
        push_unique(path.parent().unwrap_or(path).to_path_buf());
    }
    if let Some(transcript_path) = event
        .get("transcript_path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let path = Path::new(transcript_path);
        push_unique(path.parent().unwrap_or(path).to_path_buf());
    }
    if let Some(roots) = event.get("workspace_roots").and_then(Value::as_array) {
        for root in roots {
            if let Some(path) = root.as_str().filter(|s| !s.is_empty()) {
                push_unique(PathBuf::from(path));
            }
        }
    }
    candidates
}

fn cursor_hook_cwd(event: &Value) -> Option<PathBuf> {
    event
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

/// Exposes a known project root as `TRACEDECAY_PROJECT_ROOT` so later session
/// hooks can reuse it.
pub fn cursor_session_start_json(project_root: Option<&Path>, additional_context: &str) -> String {
    let mut env = serde_json::Map::new();
    if let Some(root) = project_root {
        env.insert(
            "TRACEDECAY_PROJECT_ROOT".to_string(),
            Value::String(root.to_string_lossy().to_string()),
        );
    }
    serde_json::json!({
        "additional_context": additional_context,
        "env": Value::Object(env),
    })
    .to_string()
}

fn cursor_tool_hint_input(parsed: &Value) -> ToolHintInput {
    let tool_input = parsed
        .get("tool_input")
        .or_else(|| parsed.get("toolInput"))
        .or_else(|| parsed.get("input"))
        .unwrap_or(&Value::Null);
    ToolHintInput {
        agent: HostIntegrationIdV1::Cursor,
        session_id: event_session_id(parsed),
        tool_name: text_field(parsed, &["tool_name", "toolName", "name"]),
        command: text_field(tool_input, &["command", "cmd"])
            .or_else(|| text_field(parsed, &["command", "cmd"])),
        prompt: text_field(tool_input, &["prompt", "query", "pattern", "task"])
            .or_else(|| text_field(parsed, &["prompt", "query", "pattern", "task"])),
        subagent_type: text_field(parsed, &["subagent_type", "subagentType", "agent_type"]),
        file_path: text_field(tool_input, CURSOR_FILE_PATH_FIELDS)
            .or_else(|| text_field(parsed, CURSOR_FILE_PATH_FIELDS)),
        captured_output: captured_tool_output(parsed),
        trusted_failure: trusted_tool_failure(parsed),
        // Cursor's `postToolUse` edit payload carries only the target
        // `file_path`, not the applied edit body (confirmed by the recorded
        // fixtures in `tests/hooks_lsp_suite/hooks_test.rs`), so the
        // edit-redundancy nudge cannot run from this surface. The applied edit
        // text only reaches TraceDecay on `afterFileEdit`, where
        // [`cursor_after_file_edit_hint_input`] populates `edit_text` from
        // `edits[].new_string`.
        edit_text: None,
        hints_enabled: true,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::time::Duration;
    use tracedecay_domain::configuration::ContextScoutIntentKindV1;

    use tracedecay_runtime_core::config::ProfileRoot;

    use super::{cursor_post_tool_use_decision, cursor_tool_hint_input, decide_hint};

    #[tokio::test]
    async fn transcript_ingest_forwards_its_byte_budget_to_the_daemon() {
        let daemon = crate::hooks::TestDaemonHookActionGuard::install([
            serde_json::json!({ "user_scope": true, "messages_upserted": 2 }),
        ]);
        let event = serde_json::json!({ "session_id": "cursor-budget" }).to_string();

        let profile_home = tempfile::tempdir().unwrap();
        let runtime = crate::ports::hook_runtime::crate_test_runtime(ProfileRoot::under_home(
            profile_home.path(),
        ));
        crate::hooks::ingest_transcript_for_event(
            &runtime,
            "cursor",
            &event,
            None,
            Some(4_096),
            Duration::from_millis(250),
            None,
        )
        .await;

        let calls = daemon.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, None);
        assert_eq!(calls[0].1["action"], "ingest_transcript");
        assert_eq!(calls[0].1["provider"], "cursor");
        assert_eq!(
            calls[0].1,
            serde_json::json!({
                "action": "ingest_transcript",
                "provider": "cursor",
                "user_scope": true,
                "session_id": null,
                "event_json": event,
                "messages": null,
                "max_new_bytes": 4_096,
                "format": "json",
            })
        );
    }

    fn post_tool_use_category(event: serde_json::Value) -> Option<ContextScoutIntentKindV1> {
        decide_hint(&cursor_tool_hint_input(&event)).map(|hint| hint.category)
    }

    #[test]
    fn cursor_hints_require_a_graph_in_the_active_profile() {
        let repo = tempfile::tempdir().unwrap();
        let profiles = tempfile::tempdir().unwrap();
        let owner = ProfileRoot::new(profiles.path().join("owner"));
        let other = ProfileRoot::new(profiles.path().join("other"));
        tracedecay_runtime_core::storage::pin_fixture_repository_identity(repo.path(), "proj_hint")
            .unwrap();
        let layout =
            tracedecay_runtime_core::storage::resolve_layout(repo.path(), owner.data_dir())
                .unwrap();
        std::fs::create_dir_all(&layout.data_root).unwrap();
        std::fs::File::create(&layout.graph_db_path).unwrap();
        let event = serde_json::json!({
            "cwd": repo.path(),
            "tool_name": "Grep",
            "tool_input": { "pattern": "impact", "path": "src" },
        });
        std::fs::create_dir_all(other.data_dir()).unwrap();
        let root = Some(repo.path());
        assert!(cursor_post_tool_use_decision(&other, root, &event).is_none());
        assert!(!other.is_initialized_project_root(repo.path()));
        let log =
            std::fs::read_to_string(other.data_dir().join(super::super::HOOK_ANALYTICS_FILENAME))
                .unwrap();
        let events: Vec<serde_json::Value> = log
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["event"], "hint_candidate");
        assert_eq!(events[1]["event"], "suppressed_uninitialized");
        assert_eq!(events[0]["hint_id"], events[1]["hint_id"]);
        assert!(cursor_post_tool_use_decision(&owner, root, &event).is_some());
        assert!(cursor_post_tool_use_decision(&owner, None, &event).is_none());
    }

    #[test]
    fn grep_pattern_text_does_not_override_search_classification() {
        let category = post_tool_use_category(serde_json::json!({
            "tool_name": "Grep",
            "tool_input": { "pattern": "impact", "path": "src" },
        }));
        assert_eq!(category, Some(ContextScoutIntentKindV1::Search));
    }

    #[test]
    fn shell_description_is_not_classified_as_a_prompt() {
        let category = post_tool_use_category(serde_json::json!({
            "tool_name": "Shell",
            "tool_input": {
                "command": "cargo test -p tracedecay-agent-hosts",
                "description": "Run tests to see what breaks",
            },
        }));
        assert_eq!(category, None);
    }
}
