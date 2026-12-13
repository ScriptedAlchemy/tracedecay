//! Pi coding-agent session entries.
//!
//! A Pi session file is JSONL: a `session` header line, then entries that each
//! carry a session-unique `id` and the `parentId` they branch from. The entry
//! id is the stable record identity, so a record keeps its identity when Pi
//! rewrites the file (version migration) or a later branch reorders it.

use serde_json::{Map, Value};
use tracedecay_domain::{
    CanonicalBoundaryKindV1, CanonicalGitEvidenceKindV1, CanonicalMessageRoleV1,
    CanonicalObservationEnvelopeV1, CanonicalObservationEvidenceV1, CanonicalObservationFactV1,
    CanonicalObservationRelationsV1, CanonicalReasoningVisibilityV1, CanonicalUnknownStateV1,
    ObservationId, ObservationOrderingDomainV1, ObservationSourceRangeV1, ProviderId, SessionId,
};

use crate::ObservationRecordParseErrorV1;
use crate::content::content_is_empty;
use crate::timestamp::{parse_rfc3339_timestamp, timestamp_secs};

const PROVIDER: &str = "pi";
const HEADER_RECORD_ID: &str = "session";

/// The validated `session` header that opens every Pi session file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PiSessionHeader {
    pub session_id: String,
    pub cwd: String,
    /// Session id of the file this session was forked or cloned from.
    pub parent_session_id: Option<String>,
}

/// Parse the header line. Anything other than a `session` object carrying a
/// non-empty id and cwd is not a Pi session file.
pub fn parse_session_header(line: &[u8]) -> Option<PiSessionHeader> {
    session_header(&serde_json::from_slice::<Value>(line).ok()?)
}

fn session_header(header: &Value) -> Option<PiSessionHeader> {
    if header.get("type").and_then(Value::as_str) != Some("session") {
        return None;
    }
    let session_id = non_empty_str(header, "id")?.to_owned();
    let cwd = non_empty_str(header, "cwd")?.to_owned();
    let parent_session_id = header
        .get("parentSession")
        .and_then(Value::as_str)
        .and_then(session_id_from_file_name);
    Some(PiSessionHeader {
        session_id,
        cwd,
        parent_session_id,
    })
}

/// Pi names session files `<timestamp>_<session-id>.jsonl`.
pub fn session_id_from_file_name(path: &str) -> Option<String> {
    let name = path.rsplit(['/', '\\']).next()?;
    let (_, session_id) = name.strip_suffix(".jsonl")?.split_once('_')?;
    (!session_id.is_empty()).then(|| session_id.to_owned())
}

/// `{session}:{entry id}` for entries, `{session}:session` for the header.
pub fn native_record_id(
    session_id: &str,
    entry_id: &str,
) -> Result<ObservationId, ObservationRecordParseErrorV1> {
    ObservationId::new(format!("{session_id}:{entry_id}")).map_err(|_| invalid())
}

pub fn normalize_observation(
    native: &Value,
    session_id: &str,
    transcript_path: Option<&str>,
    range: ObservationSourceRangeV1,
) -> Result<CanonicalObservationEnvelopeV1, ObservationRecordParseErrorV1> {
    normalize_pi_entry(native, session_id, transcript_path, range)
}

#[tracing::instrument(name = "capture.pi.normalize", level = "trace", skip_all)]
fn normalize_pi_entry(
    native: &Value,
    session_id: &str,
    transcript_path: Option<&str>,
    range: ObservationSourceRangeV1,
) -> Result<CanonicalObservationEnvelopeV1, ObservationRecordParseErrorV1> {
    let kind = native
        .get("type")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let session = SessionId::new(session_id).map_err(|_| invalid())?;
    let mut relations = CanonicalObservationRelationsV1::new(session);
    let mut facts = Vec::new();
    let timestamp = native
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(parse_rfc3339_timestamp);

    let (stable_record_id, native_kind) = if kind == "session" {
        let header = session_header(native).ok_or_else(invalid)?;
        if header.session_id != session_id {
            return Err(invalid());
        }
        if let Some(parent) = header.parent_session_id {
            relations =
                relations.with_parent_session_id(SessionId::new(parent).map_err(|_| invalid())?);
        }
        facts.push(session_fact(
            Some(header.cwd),
            transcript_path.map(str::to_owned),
            None,
            timestamp,
        ));
        (
            native_record_id(session_id, HEADER_RECORD_ID)?,
            kind.to_owned(),
        )
    } else {
        let entry_id = non_empty_str(native, "id").ok_or_else(invalid)?;
        let stable_record_id = native_record_id(session_id, entry_id)?;
        if let Some(parent_id) = native.get("parentId").and_then(Value::as_str) {
            relations = relations.with_parent_message_id(native_record_id(session_id, parent_id)?);
        }
        let native_kind = match kind {
            "message" => {
                let message = native
                    .get("message")
                    .filter(|message| message.is_object())
                    .ok_or_else(invalid)?;
                let role = message
                    .get("role")
                    .and_then(Value::as_str)
                    .ok_or_else(invalid)?;
                append_message(&mut facts, message, role)?;
                relations = relations.with_message_id(stable_record_id.clone());
                format!("message.{role}")
            }
            "compaction" => {
                facts.push(CanonicalObservationFactV1::Compaction {
                    summary: native
                        .get("summary")
                        .filter(|summary| !content_is_empty(summary))
                        .cloned(),
                    input_tokens: None,
                    output_tokens: None,
                });
                facts.push(CanonicalObservationFactV1::Boundary {
                    boundary_kind: CanonicalBoundaryKindV1::CompactionBoundary,
                });
                kind.to_owned()
            }
            "session_info" => {
                let title = non_empty_str(native, "name").map(str::to_owned);
                facts.push(session_fact(
                    None,
                    transcript_path.map(str::to_owned),
                    title,
                    None,
                ));
                kind.to_owned()
            }
            other => {
                facts.push(unsupported(other));
                other.to_owned()
            }
        };
        // The `session` header and `session_info` records carry richer Session
        // facts but are skipped as non-conversational; the transcript path must
        // ride the conversational records or it never reaches the row. It goes
        // in after content normalization so an empty record still refuses with
        // `Empty` instead of becoming a durable session-only observation.
        if kind != "session_info"
            && let Some(transcript_path) = transcript_path
        {
            facts.insert(
                0,
                session_fact(None, Some(transcript_path.to_owned()), None, None),
            );
        }
        (stable_record_id, native_kind)
    };

    let mut evidence =
        CanonicalObservationEvidenceV1::new(ObservationOrderingDomainV1::FileBytes, range);
    if let Some(timestamp) = timestamp {
        evidence = evidence.with_native_timestamp(timestamp);
    }
    CanonicalObservationEnvelopeV1::new(
        ProviderId::new(PROVIDER).map_err(|_| invalid())?,
        &native_kind,
        stable_record_id,
        relations,
        facts,
        evidence,
    )
    .map_err(|_| invalid())
}

fn session_fact(
    project_path: Option<String>,
    transcript_path: Option<String>,
    title: Option<String>,
    started_at: Option<i64>,
) -> CanonicalObservationFactV1 {
    CanonicalObservationFactV1::Session {
        project_path,
        location_path: None,
        transcript_path,
        title,
        started_at,
        ended_at: None,
        source: Some("pi_session".to_owned()),
        native_source: Some(PROVIDER.to_owned()),
        profile: None,
        location_provenance: None,
    }
}

fn append_message(
    facts: &mut Vec<CanonicalObservationFactV1>,
    message: &Value,
    role: &str,
) -> Result<(), ObservationRecordParseErrorV1> {
    let timestamp = message.get("timestamp").and_then(timestamp_secs);
    let model = message
        .get("model")
        .and_then(Value::as_str)
        .map(str::to_owned);
    match role {
        "user" | "custom" => {
            // Empty text is still a turn. `push_text_message` would refuse the record.
            facts.push(CanonicalObservationFactV1::Message {
                role: CanonicalMessageRoleV1::User,
                content: message
                    .get("content")
                    .map(visible_content)
                    .unwrap_or(Value::Null),
                model: None,
                timestamp,
            });
        }
        "assistant" => {
            let blocks = message
                .get("content")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            let mut visible = Vec::new();
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some("thinking") => {
                        let text = block
                            .get("thinking")
                            .filter(|text| !content_is_empty(text))
                            .cloned();
                        let redacted = block.get("redacted").and_then(Value::as_bool) == Some(true);
                        facts.push(CanonicalObservationFactV1::Reasoning {
                            visibility: if redacted || text.is_none() {
                                CanonicalReasoningVisibilityV1::Redacted
                            } else {
                                CanonicalReasoningVisibilityV1::Visible
                            },
                            content: text,
                        });
                    }
                    Some("toolCall") => append_tool_call(facts, block, timestamp)?,
                    _ => visible.push(content_block(block)),
                }
            }
            push_text_message(
                facts,
                CanonicalMessageRoleV1::Assistant,
                Some(&Value::Array(visible)),
                model,
                timestamp,
            );
        }
        "toolResult" => {
            let invocation_id = non_empty_str(message, "toolCallId")
                .map(ObservationId::new)
                .transpose()
                .map_err(|_| invalid())?;
            let content = visible_content(message.get("content").unwrap_or(&Value::Null));
            facts.push(crate::accounted_tool_result(
                invocation_id,
                content.clone(),
                message
                    .get("isError")
                    .and_then(Value::as_bool)
                    .map(|is_error| !is_error),
            ));
            // The same row is the conversational turn for this line.
            facts.push(CanonicalObservationFactV1::Message {
                role: CanonicalMessageRoleV1::Tool,
                content,
                model: None,
                timestamp,
            });
        }
        "bashExecution" => {
            facts.push(CanonicalObservationFactV1::ToolInvocation {
                invocation_id: None,
                name: "bash".to_owned(),
                arguments: serde_json::json!({ "command": message.get("command") }),
            });
            facts.push(crate::accounted_tool_result(
                None,
                message.get("output").cloned().unwrap_or(Value::Null),
                message
                    .get("exitCode")
                    .and_then(Value::as_i64)
                    .map(|code| code == 0),
            ));
        }
        // The prompt and tool loadout replay; not conversation content.
        other => facts.push(unsupported(&format!("message.{other}"))),
    }
    if facts.is_empty() {
        return Err(ObservationRecordParseErrorV1::Empty);
    }
    Ok(())
}

fn push_text_message(
    facts: &mut Vec<CanonicalObservationFactV1>,
    role: CanonicalMessageRoleV1,
    content: Option<&Value>,
    model: Option<String>,
    timestamp: Option<i64>,
) {
    let Some(content) = content
        .map(visible_content)
        .filter(|c| !content_is_empty(c))
    else {
        return;
    };
    facts.push(CanonicalObservationFactV1::Message {
        role,
        content,
        model,
        timestamp,
    });
}

/// Pi's built-in `edit` and `write` tools name the file they change in
/// `arguments.path`; that call is the edited-file evidence.
// ponytail: an edit is recorded from the model's call, so a call whose
// result later reports `isError` still names its path; correlating the
// result would need cross-record state.
fn append_tool_call(
    facts: &mut Vec<CanonicalObservationFactV1>,
    block: &Value,
    timestamp: Option<i64>,
) -> Result<(), ObservationRecordParseErrorV1> {
    let name = non_empty_str(block, "name").ok_or_else(invalid)?;
    let invocation_id = ObservationId::new(non_empty_str(block, "id").ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    let arguments = block.get("arguments").cloned().unwrap_or(Value::Null);
    if matches!(name, "edit" | "write")
        && let Some(path) = arguments
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
    {
        let mut content = Map::new();
        content.insert("type".to_owned(), Value::String("toolCall".to_owned()));
        content.insert(
            "id".to_owned(),
            Value::String(invocation_id.as_str().to_owned()),
        );
        content.insert("change_type".to_owned(), Value::String(name.to_owned()));
        if let Some(micros) = timestamp.and_then(|secs| secs.checked_mul(1_000_000)) {
            content.insert("edited_at_micros".to_owned(), Value::from(micros));
        }
        facts.push(CanonicalObservationFactV1::Git {
            evidence_kind: CanonicalGitEvidenceKindV1::FileEdit,
            reference: Some(path.to_owned()),
            content: Some(Value::Object(content)),
        });
    }
    facts.push(CanonicalObservationFactV1::ToolInvocation {
        invocation_id: Some(invocation_id),
        name: name.to_owned(),
        arguments,
    });
    Ok(())
}

/// Image payloads are base64; the transcript keeps their presence and media
/// type, never the bytes.
fn visible_content(content: &Value) -> Value {
    match content {
        Value::Array(blocks) => Value::Array(blocks.iter().map(content_block).collect()),
        other => other.clone(),
    }
}

fn content_block(block: &Value) -> Value {
    if block.get("type").and_then(Value::as_str) == Some("image") {
        return serde_json::json!({ "type": "image", "mimeType": block.get("mimeType") });
    }
    block.clone()
}

fn unsupported(native_kind: &str) -> CanonicalObservationFactV1 {
    CanonicalObservationFactV1::Unknown {
        native_kind: native_kind.to_owned(),
        state: CanonicalUnknownStateV1::Unsupported,
    }
}

fn non_empty_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

const fn invalid() -> ObservationRecordParseErrorV1 {
    ObservationRecordParseErrorV1::InvalidCanonicalEnvelope
}

#[cfg(test)]
mod tests {
    use super::parse_session_header;

    #[test]
    fn parses_identity_scope_and_parent_filename() {
        let line = br#"{
            "type":"session",
            "id":"child-session",
            "cwd":"/work/project",
            "parentSession":"sessions/2026-09-25T16-00-00-000Z_parent-session.jsonl",
            "timestamp":"2026-09-25T16:00:00.000Z"
        }"#;

        let header = parse_session_header(line).expect("valid Pi session header");
        assert_eq!(header.session_id, "child-session");
        assert_eq!(header.cwd, "/work/project");
        assert_eq!(header.parent_session_id.as_deref(), Some("parent-session"));
    }

    #[test]
    fn rejects_headers_without_the_pi_session_contract() {
        let lines: [&[u8]; 6] = [
            br#"{"type":"message","id":"a","cwd":"/work"}"#.as_slice(),
            br#"{"type":"session","id":"","cwd":"/work"}"#,
            br#"{"type":"session","id":"child","cwd":""}"#,
            br#"{"type":"session","id":123,"cwd":"/work"}"#,
            b"not json",
            b"[]",
        ];

        for line in lines {
            assert_eq!(parse_session_header(line), None, "{line:?}");
        }

        let header = parse_session_header(
            br#"{"type":"session","id":"child","cwd":"/work","parentSession":"parent-session"}"#,
        )
        .unwrap();
        assert_eq!(header.parent_session_id, None);
    }

    #[test]
    fn parent_session_accepts_a_platform_native_file_path() {
        let header = parse_session_header(
            br#"{"type":"session","id":"child","cwd":"/work","parentSession":"C:\\pi\\sessions\\1_parent.jsonl"}"#,
        )
        .unwrap();
        assert_eq!(header.parent_session_id.as_deref(), Some("parent"));
    }
}
