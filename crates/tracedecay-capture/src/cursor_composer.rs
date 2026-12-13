use serde_json::Value;
use sha2::{Digest, Sha256};
use tracedecay_domain::canonical_text::encode_lowercase_hex;
use tracedecay_domain::{
    CanonicalGitEvidenceKindV1, CanonicalMessageRoleV1, CanonicalObservationEnvelopeV1,
    CanonicalObservationEvidenceV1, CanonicalObservationFactV1, CanonicalObservationRelationsV1,
    CanonicalReasoningVisibilityV1, CanonicalUnknownStateV1, CanonicalWorkflowSemanticKindV1,
    ObservationId, ObservationOrderingDomainV1, ObservationSourceIdentityV1, ProviderId,
    ProviderUsageCounterSemanticsV1, ProviderUsageCountersV1, ProviderUsageModelV1,
    ProviderUsageScopeV1, SessionId,
};
use tracedecay_store::cursor_dispatch::cursor_model_string;

use crate::git_facts::append_diff_and_pull_request_facts;
use crate::{
    ObservationRecordParseErrorV1, parse::canonical_u64_i64, parse_rfc3339_timestamp,
    parse_rfc3339_timestamp_micros,
};

const PROVIDER: &str = "cursor";

pub fn normalize_cursor_composer_observation(
    native: &Value,
    composer_id: &str,
    stable_record_id: ObservationId,
    range: tracedecay_domain::ObservationSourceRangeV1,
    position: u64,
) -> Result<CanonicalObservationEnvelopeV1, ObservationRecordParseErrorV1> {
    normalize_cursor_composer_observation_with_message_id(
        native,
        composer_id,
        stable_record_id.clone(),
        stable_record_id,
        range,
        position,
    )
}

pub fn normalize_cursor_composer_observation_with_message_id(
    native: &Value,
    composer_id: &str,
    stable_record_id: ObservationId,
    projected_message_id: ObservationId,
    range: tracedecay_domain::ObservationSourceRangeV1,
    position: u64,
) -> Result<CanonicalObservationEnvelopeV1, ObservationRecordParseErrorV1> {
    normalize_composer_bubble_record(
        native,
        composer_id,
        stable_record_id,
        projected_message_id,
        range,
        position,
    )
}

/// Cursor composer composition for one source bubble, not a per-token walk.
#[tracing::instrument(name = "capture.cursor_composer.normalize", level = "trace", skip_all)]
fn normalize_composer_bubble_record(
    native: &Value,
    composer_id: &str,
    stable_record_id: ObservationId,
    projected_message_id: ObservationId,
    range: tracedecay_domain::ObservationSourceRangeV1,
    position: u64,
) -> Result<CanonicalObservationEnvelopeV1, ObservationRecordParseErrorV1> {
    let timestamp = composer_created_at_secs(native.get("createdAt"));
    let mut relations = CanonicalObservationRelationsV1::new(
        SessionId::new(composer_id)
            .map_err(|_| ObservationRecordParseErrorV1::NormalizationFailed)?,
    )
    .with_message_id(projected_message_id);
    // Cursor composerId is the native chat/thread identity for store.db / vscdb.
    if let Ok(thread_id) = ObservationId::new(composer_id) {
        relations = relations.with_thread_id(thread_id);
    }
    if let Some(parent) = native
        .get("tracedecayParentComposerId")
        .and_then(Value::as_str)
        .and_then(|parent| SessionId::new(parent).ok())
    {
        relations = relations.with_parent_session_id(parent);
        if let Some(tool_call_id) = native
            .get("tracedecayParentToolCallId")
            .and_then(Value::as_str)
            .and_then(|id| ObservationId::new(id).ok())
        {
            relations = relations.with_parent_tool_use_id(tool_call_id);
        }
    }
    let mut facts = Vec::new();
    if let Some(project_path) = native
        .get("tracedecayProjectPath")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())
    {
        facts.push(CanonicalObservationFactV1::Session {
            project_path: Some(project_path.to_string()),
            location_path: Some(project_path.to_string()),
            transcript_path: native
                .get("tracedecayTranscriptPath")
                .and_then(Value::as_str)
                .map(str::to_string),
            title: native
                .get("tracedecaySessionTitle")
                .and_then(Value::as_str)
                .map(str::to_string),
            started_at: composer_session_time_secs(native.get("tracedecaySessionStartedAt")),
            ended_at: composer_session_time_secs(native.get("tracedecaySessionEndedAt")),
            source: Some("cursor_composer".to_string()),
            native_source: Some("cursor".to_string()),
            profile: None,
            location_provenance: Some("workspace_envelope".to_string()),
        });
    }

    if let Some(text) = native
        .get("text")
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
    {
        facts.push(CanonicalObservationFactV1::Message {
            role: match native.get("type").and_then(Value::as_i64) {
                Some(1) => CanonicalMessageRoleV1::User,
                Some(2) => CanonicalMessageRoleV1::Assistant,
                _ => CanonicalMessageRoleV1::Unknown,
            },
            content: Value::String(text.to_string()),
            model: ["model", "modelId", "modelName", "tracedecaySessionModel"]
                .into_iter()
                .find_map(|key| native.get(key).and_then(Value::as_str))
                .filter(|model| !model.trim().is_empty())
                .map(str::to_string),
            timestamp,
        });
    }

    if let Some(tool) = native.get("toolFormerData").filter(|tool| !tool.is_null()) {
        let invocation_id = composer_observation_id(
            tool.get("toolCallId")
                .or_else(|| tool.get("id"))
                .and_then(Value::as_str),
        );
        if let Some(name) = tool
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.trim().is_empty())
        {
            facts.push(CanonicalObservationFactV1::ToolInvocation {
                invocation_id: invocation_id.clone(),
                name: name.to_owned(),
                arguments: Value::Null,
            });
        }
        if tool.get("result").is_some_and(|result| !result.is_null()) {
            facts.push(crate::accounted_tool_result_with_recorded_output(
                invocation_id,
                Value::Null,
                tool.get("status")
                    .and_then(Value::as_str)
                    .and_then(composer_tool_result_success),
                tool.get("result"),
            ));
        }
        if let Some(path) = composer_edit_tool_path(tool) {
            let mut content = serde_json::Map::new();
            content.insert(
                "type".to_string(),
                Value::String("toolFormerData".to_string()),
            );
            if let Some(name) = tool.get("name").filter(|name| name.is_string()) {
                content.insert("name".to_string(), name.clone());
            }
            if let Some(edited_at_micros) = composer_created_at_micros(native.get("createdAt")) {
                content.insert(
                    "edited_at_micros".to_string(),
                    Value::from(edited_at_micros),
                );
            }
            facts.push(CanonicalObservationFactV1::Git {
                evidence_kind: CanonicalGitEvidenceKindV1::FileEdit,
                reference: Some(path),
                content: Some(Value::Object(content)),
            });
        }
    }

    if let Some(thinking) = native
        .pointer("/thinking/text")
        .filter(|thinking| !thinking.is_null())
        .cloned()
    {
        facts.push(CanonicalObservationFactV1::Reasoning {
            visibility: CanonicalReasoningVisibilityV1::Visible,
            content: Some(thinking),
        });
    }

    if let Some(token_count) = native.get("tokenCount") {
        let input_tokens = canonical_u64_i64(token_count.get("inputTokens"));
        let output_tokens = canonical_u64_i64(token_count.get("outputTokens"));
        let total_tokens = canonical_u64_i64(
            token_count
                .get("totalTokens")
                .or_else(|| token_count.get("total_tokens")),
        );
        if input_tokens.is_some() || output_tokens.is_some() || total_tokens.is_some() {
            // A bubble's tokenCount is that bubble's own token spend, and the
            // envelope relations already carry the composer session and bubble
            // message identity: message scope, delta semantics. Only the
            // bubble's own model spellings name the model, the session-level
            // `modelConfig` (`tracedecaySessionModel`) is not per-message
            // evidence and mid-session model switches would misattribute it.
            facts.push(CanonicalObservationFactV1::ProviderUsage {
                model: cursor_model_string(native).map_or(
                    ProviderUsageModelV1::Unknown {
                        reason: CanonicalUnknownStateV1::Absent,
                    },
                    |model| ProviderUsageModelV1::Known { model },
                ),
                native_scope: ProviderUsageScopeV1::Message,
                counter_semantics: ProviderUsageCounterSemanticsV1::Delta,
                counters: ProviderUsageCountersV1::Known {
                    input_tokens,
                    output_tokens,
                    cache_read_tokens: None,
                    cache_write_tokens: None,
                    reasoning_tokens: None,
                    total_tokens,
                },
                request_id: None,
                native_kind: "bubble".to_string(),
                native_field: "tokenCount".to_string(),
            });
        }
    }

    append_composer_git_facts(native, &mut facts);
    append_composer_todo_lifecycle_facts(native, composer_id, &mut facts);
    if native
        .get("isCompacted")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        facts.push(CanonicalObservationFactV1::Compaction {
            summary: native.get("text").cloned(),
            input_tokens: None,
            output_tokens: None,
        });
    }
    if facts.is_empty() {
        facts.push(CanonicalObservationFactV1::Unknown {
            native_kind: "bubble".to_string(),
            state: CanonicalUnknownStateV1::Absent,
        });
    }

    let mut evidence =
        CanonicalObservationEvidenceV1::new(ObservationOrderingDomainV1::SnapshotOrder, range)
            .with_native_sequence(position);
    if let Some(timestamp) = timestamp {
        evidence = evidence.with_native_timestamp(timestamp);
    }
    CanonicalObservationEnvelopeV1::new(
        ProviderId::new(PROVIDER)
            .map_err(|_| ObservationRecordParseErrorV1::NormalizationFailed)?,
        "bubble",
        stable_record_id,
        relations,
        facts,
        evidence,
    )
    .map_err(|_| ObservationRecordParseErrorV1::NormalizationFailed)
}

fn append_composer_git_facts(native: &Value, facts: &mut Vec<CanonicalObservationFactV1>) {
    if let Some(commits) = native.get("commits").and_then(Value::as_array) {
        for commit in commits {
            let reference = ["hash", "sha", "id"]
                .into_iter()
                .find_map(|key| commit.get(key).and_then(Value::as_str))
                .map(str::to_string);
            facts.push(CanonicalObservationFactV1::Git {
                evidence_kind: CanonicalGitEvidenceKindV1::Commit,
                reference,
                content: None,
            });
        }
    }
    let has_diffs = native
        .get("gitDiffs")
        .and_then(Value::as_array)
        .is_some_and(|diffs| !diffs.is_empty());
    let pull_request_references = native
        .get("pullRequests")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|pull_request| {
            ["url", "htmlUrl", "html_url", "id"]
                .into_iter()
                .find_map(|key| pull_request.get(key).and_then(Value::as_str))
                .map(str::to_string)
        });
    append_diff_and_pull_request_facts(facts, has_diffs, pull_request_references);
}

/// Map native Composer `todos[{id,content,status}]` into `WorkflowLifecycle`
/// `TodoList` + `TodoItem` facts. Only copies fields present on each native item;
/// never invents revision, list ids beyond `composerId`, or statuses.
fn append_composer_todo_lifecycle_facts(
    native: &Value,
    composer_id: &str,
    facts: &mut Vec<CanonicalObservationFactV1>,
) {
    let Some(todos) = native.get("todos").and_then(Value::as_array) else {
        return;
    };
    let mut items = Vec::new();
    for (index, todo) in todos.iter().enumerate() {
        let Some(content) = todo
            .get("content")
            .and_then(Value::as_str)
            .filter(|content| !content.trim().is_empty())
        else {
            continue;
        };
        let Some(item_id) = todo
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .map(str::to_string)
        else {
            continue;
        };
        let status = todo
            .get("status")
            .and_then(Value::as_str)
            .filter(|status| !status.trim().is_empty())
            .map(str::to_string);
        items.push((index as u64, item_id, status, content.to_string()));
    }
    if items.is_empty() {
        return;
    }
    facts.push(CanonicalObservationFactV1::WorkflowLifecycle {
        semantic_kind: CanonicalWorkflowSemanticKindV1::TodoList,
        provider_reference: Some(composer_id.to_string()),
        item_id: None,
        parent_reference: None,
        list_reference: None,
        state: None,
        status: None,
        item_order: None,
        revision: None,
        event_sequence: None,
        content: None,
    });
    for (item_order, item_id, status, content) in items {
        facts.push(CanonicalObservationFactV1::WorkflowLifecycle {
            semantic_kind: CanonicalWorkflowSemanticKindV1::TodoItem,
            provider_reference: Some(item_id.clone()),
            item_id: Some(item_id),
            parent_reference: None,
            list_reference: Some(composer_id.to_string()),
            state: None,
            status,
            item_order: Some(item_order),
            revision: None,
            event_sequence: None,
            content: Some(Value::String(content)),
        });
    }
}

pub fn normalize_cursor_composer_envelope_observation(
    native: &Value,
    composer_id: &str,
    project_path: Option<&str>,
    stable_record_id: ObservationId,
    range: tracedecay_domain::ObservationSourceRangeV1,
    position: u64,
) -> Result<CanonicalObservationEnvelopeV1, ObservationRecordParseErrorV1> {
    // Same snapshot-ordered source as composer bubbles: no byte-backed range.
    // Bubble and envelope failures share the one composer failure key.

    normalize_composer_envelope_record(
        native,
        composer_id,
        project_path,
        stable_record_id,
        range,
        position,
    )
}

/// Cursor composer composition for one source envelope, not a per-token walk.
#[tracing::instrument(
    name = "capture.cursor_composer.normalize_envelope",
    level = "trace",
    skip_all
)]
fn normalize_composer_envelope_record(
    native: &Value,
    composer_id: &str,
    project_path: Option<&str>,
    stable_record_id: ObservationId,
    range: tracedecay_domain::ObservationSourceRangeV1,
    position: u64,
) -> Result<CanonicalObservationEnvelopeV1, ObservationRecordParseErrorV1> {
    let timestamp = composer_created_at_secs(native.get("createdAt"));
    let mut relations = CanonicalObservationRelationsV1::new(
        SessionId::new(composer_id)
            .map_err(|_| ObservationRecordParseErrorV1::NormalizationFailed)?,
    );
    if let Ok(thread_id) = ObservationId::new(composer_id) {
        relations = relations.with_thread_id(thread_id);
    }
    let mut facts = Vec::new();
    append_composer_todo_lifecycle_facts(native, composer_id, &mut facts);
    if facts.is_empty() {
        return Err(ObservationRecordParseErrorV1::NormalizationFailed);
    }
    if let Some(project_path) = project_path {
        facts.insert(
            0,
            CanonicalObservationFactV1::Session {
                project_path: Some(project_path.to_string()),
                location_path: Some(project_path.to_string()),
                transcript_path: None,
                title: native
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                started_at: composer_created_at_secs(native.get("createdAt")),
                ended_at: composer_created_at_secs(native.get("lastUpdatedAt")),
                source: Some("cursor_composer".to_string()),
                native_source: Some("cursor".to_string()),
                profile: None,
                location_provenance: Some("workspace_envelope".to_string()),
            },
        );
    }
    let mut evidence =
        CanonicalObservationEvidenceV1::new(ObservationOrderingDomainV1::SnapshotOrder, range)
            .with_native_sequence(position);
    if let Some(timestamp) = timestamp {
        evidence = evidence.with_native_timestamp(timestamp);
    }
    CanonicalObservationEnvelopeV1::new(
        ProviderId::new(PROVIDER)
            .map_err(|_| ObservationRecordParseErrorV1::NormalizationFailed)?,
        "envelope",
        stable_record_id,
        relations,
        facts,
        evidence,
    )
    .map_err(|_| ObservationRecordParseErrorV1::NormalizationFailed)
}

fn composer_observation_id(native_id: Option<&str>) -> Option<ObservationId> {
    native_id.and_then(|native_id| ObservationId::new(native_id).ok())
}

/// Exact allowlist for `toolFormerData.status` → `ToolResult.success`.
/// Unknown statuses stay `None` (not a concrete failure/`Some(false)`).
fn composer_tool_result_success(status: &str) -> Option<bool> {
    match status {
        "completed" | "success" | "succeeded" => Some(true),
        _ => None,
    }
}

pub fn composer_observation_with_session(
    bubble: &Value,
    project_path: Option<&str>,
    envelope: Option<&Value>,
) -> Value {
    let mut native = bubble.clone();
    if let Some(object) = native.as_object_mut() {
        if let Some(project_path) = project_path {
            object.insert(
                "tracedecayProjectPath".to_string(),
                Value::String(project_path.to_string()),
            );
        }
        if let Some(envelope) = envelope {
            for (key, value) in [
                ("tracedecaySessionTitle", envelope.get("name")),
                (
                    "tracedecaySessionModel",
                    envelope.pointer("/modelConfig/modelName"),
                ),
                ("tracedecaySessionStartedAt", envelope.get("createdAt")),
                ("tracedecaySessionEndedAt", envelope.get("lastUpdatedAt")),
            ] {
                if let Some(value) = value.filter(|value| !value.is_null()) {
                    object.insert(key.to_string(), value.clone());
                }
            }
            // A subagent composer's `subagentInfo` names the composer that
            // spawned it and the spawning `task_v2` calls in order; the first
            // is the spawn, later ones resumed it.
            if let Some(spawn) = envelope.get("subagentInfo")
                && let Some(parent) = spawn
                    .get("parentComposerId")
                    .filter(|parent| parent.as_str().is_some_and(|parent| !parent.is_empty()))
            {
                object.insert("tracedecayParentComposerId".to_string(), parent.clone());
                if let Some(call) = spawn
                    .pointer("/toolCallIdHistory/0")
                    .or_else(|| spawn.get("toolCallId"))
                    .filter(|call| call.is_string())
                {
                    object.insert("tracedecayParentToolCallId".to_string(), call.clone());
                }
            }
        }
    }
    native
}

pub fn cursor_composer_native_record_id(
    composer_id: &str,
    bubble_id: &str,
) -> Result<ObservationId, String> {
    let mut hasher = Sha256::new();
    hasher.update(b"tracedecay.cursor-composer-native-record.v1\0");
    hasher.update(composer_id.as_bytes());
    hasher.update([0]);
    hasher.update(bubble_id.as_bytes());
    ObservationId::new(format!(
        "cursor.composer.sha256:{}",
        encode_lowercase_hex(&hasher.finalize())
    ))
    .map_err(|error| format!("invalid Cursor composer native identity: {error}"))
}

pub fn cursor_composer_envelope_source(
    composer_id: &str,
) -> Result<ObservationSourceIdentityV1, String> {
    let source_key = SessionId::new(format!("{composer_id}:composerData"))
        .map_err(|error| format!("invalid Cursor composer envelope source key: {error}"))?;
    ObservationSourceIdentityV1::for_provider_source(
        ProviderId::new(PROVIDER)
            .map_err(|error| format!("invalid Cursor provider id: {error}"))?,
        SessionId::new(composer_id)
            .map_err(|error| format!("invalid Cursor composer id: {error}"))?,
        source_key,
    )
    .map_err(|error| format!("invalid Cursor composer envelope source: {error}"))
}

pub fn composer_envelope_todo_checkpoint(native: &Value) -> Option<u64> {
    let todos = native.get("todos")?.as_array()?;
    let mut hasher = Sha256::new();
    hasher.update(b"tracedecay.cursor-composer-todo-checkpoint.v1\0");
    let mut any = false;
    for (index, todo) in todos.iter().enumerate() {
        let Some(item_id) = todo
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
        else {
            continue;
        };
        let Some(content) = todo
            .get("content")
            .and_then(Value::as_str)
            .filter(|content| !content.trim().is_empty())
        else {
            continue;
        };
        any = true;
        hasher.update(u64::try_from(index).ok()?.to_le_bytes());
        hasher.update(u64::try_from(item_id.len()).ok()?.to_le_bytes());
        hasher.update(item_id.as_bytes());
        hasher.update(u64::try_from(content.len()).ok()?.to_le_bytes());
        hasher.update(content.as_bytes());
        if let Some(status) = todo
            .get("status")
            .and_then(Value::as_str)
            .filter(|status| !status.trim().is_empty())
        {
            hasher.update([1]);
            hasher.update(u64::try_from(status.len()).ok()?.to_le_bytes());
            hasher.update(status.as_bytes());
        } else {
            hasher.update([0]);
        }
    }
    if !any {
        return None;
    }
    let digest = hasher.finalize();
    let mut bytes = [0_u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    Some(u64::from_le_bytes(bytes).max(1))
}

pub fn cursor_composer_envelope_native_record_id(
    composer_id: &str,
    checkpoint: u64,
) -> Result<ObservationId, String> {
    let mut hasher = Sha256::new();
    hasher.update(b"tracedecay.cursor-composer-envelope.v1\0");
    hasher.update(composer_id.as_bytes());
    hasher.update([0]);
    hasher.update(checkpoint.to_le_bytes());
    ObservationId::new(format!(
        "cursor.composer.envelope.sha256:{}",
        encode_lowercase_hex(&hasher.finalize())
    ))
    .map_err(|error| format!("invalid Cursor composer envelope native identity: {error}"))
}

/// Bubble and envelope `createdAt` / `lastUpdatedAt`: epoch milliseconds in
/// older snapshots, RFC3339 text in current ones.
fn composer_created_at_micros(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(millis) => millis
            .as_i64()
            .filter(|millis| *millis > 0)?
            .checked_mul(1_000),
        Value::String(text) => parse_rfc3339_timestamp_micros(text),
        _ => None,
    }
}

fn composer_created_at_secs(value: Option<&Value>) -> Option<i64> {
    composer_created_at_micros(value).map(|micros| micros / 1_000_000)
}

/// Session envelope timestamps copied into synthetic bubble fields. Older
/// envelopes carry positive epoch milliseconds; current envelopes carry
/// RFC3339 text. Keep integer division direct so overflow has the same
/// saturating-free result as the historical millisecond-only conversion.
fn composer_session_time_secs(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(millis) => millis
            .as_i64()
            .filter(|millis| *millis > 0)
            .map(|millis| millis / 1_000),
        Value::String(text) => parse_rfc3339_timestamp(text),
        _ => None,
    }
}

/// Composer tools whose completed `toolFormerData.params.relativeWorkspacePath`
/// names the file they changed (`edit_file_v2`, `delete_file`, and the other
/// edit/write/patch/replace tools). Read-only tools name their target under
/// other keys and never match.
fn composer_edit_tool_path(tool: &Value) -> Option<String> {
    let name = tool
        .get("name")
        .and_then(Value::as_str)?
        .to_ascii_lowercase();
    if !["edit", "write", "patch", "replace", "delete"]
        .iter()
        .any(|needle| name.contains(needle))
        || tool.get("status").and_then(Value::as_str) != Some("completed")
    {
        return None;
    }
    let params = match tool.get("params")? {
        Value::String(raw) => serde_json::from_str::<Value>(raw).ok()?,
        params => params.clone(),
    };
    params
        .get("relativeWorkspacePath")
        .and_then(Value::as_str)
        .filter(|path| !path.trim().is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn session_envelope_times_accept_both_epoch_millis_and_rfc3339() {
        let record_id = cursor_composer_native_record_id("comp-1", "b-1").unwrap();
        let range = ObservationSourceRangeV1::new(0, 1).unwrap();

        for (created_at, updated_at, started_at, ended_at) in [
            (
                json!(1_700_000_000_000_i64),
                json!(1_700_000_001_000_i64),
                Some(1_700_000_000),
                Some(1_700_000_001),
            ),
            (
                json!("2023-11-14T22:13:20.123Z"),
                json!("2023-11-14T22:13:21Z"),
                Some(1_700_000_000),
                Some(1_700_000_001),
            ),
        ] {
            let envelope = json!({
                "createdAt": created_at,
                "lastUpdatedAt": updated_at,
            });
            let bubble = json!({"type": 2, "text": "hello", "createdAt": created_at});
            let native =
                composer_observation_with_session(&bubble, Some("/project"), Some(&envelope));
            let observation = normalize_cursor_composer_observation_with_message_id(
                &native,
                "comp-1",
                record_id.clone(),
                record_id.clone(),
                range,
                0,
            )
            .unwrap();
            let session = observation
                .facts()
                .iter()
                .find_map(|fact| match fact {
                    CanonicalObservationFactV1::Session {
                        started_at,
                        ended_at,
                        ..
                    } => Some((*started_at, *ended_at)),
                    _ => None,
                })
                .expect("session fact");
            assert_eq!(session, (started_at, ended_at));
        }
    }

    #[test]
    fn non_positive_or_malformed_session_times_are_absent() {
        assert_eq!(composer_session_time_secs(Some(&json!(0))), None);
        assert_eq!(composer_session_time_secs(Some(&json!(-1))), None);
        assert_eq!(composer_session_time_secs(Some(&json!(true))), None);
        assert_eq!(
            composer_session_time_secs(Some(&json!(i64::MAX))),
            Some(i64::MAX / 1_000)
        );
        assert_eq!(
            composer_session_time_secs(Some(&json!("2023-11-14T22:13:20.123Z"))),
            Some(1_700_000_000)
        );
        assert_eq!(
            composer_session_time_secs(Some(&json!("1700000000000"))),
            None,
            "synthetic session fields historically accepted JSON numbers only"
        );
        assert_eq!(composer_session_time_secs(Some(&json!("not-a-time"))), None);
    }
}
