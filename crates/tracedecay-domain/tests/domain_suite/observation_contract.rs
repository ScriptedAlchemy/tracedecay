use std::cmp::Ordering;
use std::collections::BTreeSet;

use serde_json::{Value, json};
use tracedecay_domain::{
    CanonicalClaudeSanitizationReceiptMaterialV1, CanonicalMessageRoleV1,
    CanonicalObservationEnvelopeV1, CanonicalObservationEvidenceV1, CanonicalObservationFactV1,
    CanonicalObservationIdV1, CanonicalObservationRelationsV1, CanonicalReasoningVisibilityV1,
    CanonicalWorkflowSemanticKindV1, ComponentVersion, DurableObservationV1,
    MAX_CANONICAL_OBSERVATION_FACTS_V1, MAX_OBSERVATION_RECORD_BYTES,
    MAX_OBSERVATION_STRUCTURE_DEPTH, MAX_OBSERVATION_STRUCTURE_VALUES,
    ObservationCollisionOutcomeV1, ObservationContractError, ObservationId,
    ObservationIdentityMaterialV1, ObservationOrderingDomainV1, ObservationPositionalOccurrenceV1,
    ObservationScopeV1, ObservationSourceCursorV1, ObservationSourceGenerationV1,
    ObservationSourceIdentityV1, ObservationSourceRangeV1, PayloadReferenceV1, ProjectId,
    ProviderId, ProviderUsageContractDimensionV1, RetentionClass, SanitizationReceiptId,
    SanitizationReceiptRefV1, SanitizationReceiptV1, SanitizerDispositionV1, SensitivityV1,
    SessionId, classify_observation_collision, tool_result_output_cut_state,
    tool_result_visible_text,
};

fn source(session_id: &str) -> ObservationSourceIdentityV1 {
    ObservationSourceIdentityV1::new(SessionId::new(session_id).unwrap()).unwrap()
}

fn provider_source(provider: &str, session_id: &str) -> ObservationSourceIdentityV1 {
    ObservationSourceIdentityV1::for_provider(
        ProviderId::new(provider).unwrap(),
        SessionId::new(session_id).unwrap(),
    )
    .unwrap()
}

fn profile_material() -> ObservationIdentityMaterialV1 {
    ObservationIdentityMaterialV1::for_native_record(
        source("session.fixture"),
        ObservationScopeV1::Profile,
        ObservationSourceGenerationV1::new(7).unwrap(),
        ObservationSourceRangeV1::new(12, 34).unwrap(),
        ObservationOrderingDomainV1::FileBytes,
        ObservationId::new("record.fixture").unwrap(),
    )
    .unwrap()
}

fn receipt_ref() -> SanitizationReceiptRefV1 {
    SanitizationReceiptRefV1::new(
        SanitizationReceiptId::new("receipt.fixture").unwrap(),
        ComponentVersion::new("sanitizer.fixture.v1").unwrap(),
    )
    .unwrap()
}

fn accepted_receipt(payload: &Value) -> SanitizationReceiptV1 {
    SanitizationReceiptV1::new(
        receipt_ref(),
        SanitizerDispositionV1::Accepted,
        SensitivityV1::NonSensitive,
        Some(PayloadReferenceV1::for_payload(payload).unwrap()),
    )
    .unwrap()
}

fn durable(material: ObservationIdentityMaterialV1, payload: Value) -> DurableObservationV1 {
    DurableObservationV1::new(
        material,
        accepted_receipt(&payload),
        RetentionClass::new("transcript.fixture").unwrap(),
        payload,
    )
    .unwrap()
}

fn envelope_with_content(
    content: Value,
) -> Result<CanonicalObservationEnvelopeV1, ObservationContractError> {
    CanonicalObservationEnvelopeV1::new(
        ProviderId::new("fixture-provider").unwrap(),
        "message",
        ObservationId::new("message.fixture").unwrap(),
        CanonicalObservationRelationsV1::new(SessionId::new("session.fixture").unwrap()),
        vec![CanonicalObservationFactV1::Message {
            role: CanonicalMessageRoleV1::Assistant,
            content,
            model: None,
            timestamp: None,
        }],
        CanonicalObservationEvidenceV1::new(
            ObservationOrderingDomainV1::FileBytes,
            ObservationSourceRangeV1::new(1, 2).unwrap(),
        ),
    )
}

fn json_structure_metrics(value: &Value) -> (usize, usize) {
    let mut values = 0usize;
    let mut max_depth = 0usize;
    let mut stack = vec![(value, 1usize)];
    while let Some((current, depth)) = stack.pop() {
        values += 1;
        max_depth = max_depth.max(depth);
        match current {
            Value::Array(items) => stack.extend(items.iter().map(|item| (item, depth + 1))),
            Value::Object(fields) => {
                stack.extend(fields.values().map(|item| (item, depth + 1)));
            }
            _ => {}
        }
    }
    (values, max_depth)
}

fn nested_arrays(depth: usize) -> Value {
    (0..depth).fold(Value::Null, |value, _| Value::Array(vec![value]))
}

#[test]
fn tool_invocation_without_a_host_id_round_trips_without_inventing_one() {
    let fact: CanonicalObservationFactV1 = serde_json::from_value(json!({
        "kind": "tool_invocation",
        "name": "Read",
        "arguments": {"path": "src/lib.rs"}
    }))
    .unwrap();

    assert!(matches!(
        &fact,
        CanonicalObservationFactV1::ToolInvocation {
            invocation_id: None,
            ..
        }
    ));
    let encoded = serde_json::to_value(fact).unwrap();
    assert!(encoded.get("invocation_id").is_none());
}

#[test]
fn uncorrelated_usage_retains_native_evidence_and_requires_missing_dimensions() {
    let fact = |missing_dimensions| CanonicalObservationFactV1::UncorrelatedUsage {
        input_tokens: Some(11),
        output_tokens: Some(7),
        cache_read_tokens: None,
        cache_write_tokens: None,
        reasoning_tokens: None,
        total_tokens: Some(18),
        native_kind: "_usage".to_owned(),
        native_field: "usage".to_owned(),
        missing_dimensions,
    };
    let valid = fact(BTreeSet::from([
        ProviderUsageContractDimensionV1::Model,
        ProviderUsageContractDimensionV1::Scope,
    ]));
    let wire = serde_json::to_value(&valid).unwrap();
    assert_eq!(wire["total_tokens"], 18);
    assert_eq!(wire["native_kind"], "_usage");
    assert_eq!(wire["native_field"], "usage");
    assert_eq!(wire["missing_dimensions"], json!(["model", "scope"]));

    let error = CanonicalObservationEnvelopeV1::new(
        ProviderId::new("fixture-provider").unwrap(),
        "usage",
        ObservationId::new("usage.fixture").unwrap(),
        CanonicalObservationRelationsV1::new(SessionId::new("session.fixture").unwrap()),
        vec![fact(BTreeSet::new())],
        CanonicalObservationEvidenceV1::new(
            ObservationOrderingDomainV1::SnapshotOrder,
            ObservationSourceRangeV1::new(1, 2).unwrap(),
        ),
    )
    .unwrap_err();
    assert_eq!(error, ObservationContractError::InvalidCanonicalPayload);
}

#[test]
fn observation_ids_are_stable_and_payload_objects_are_canonical() {
    let material = profile_material();
    let observation_id = CanonicalObservationIdV1::derive(&material).unwrap();
    let idempotency_key = CanonicalObservationIdV1::derive(&material).unwrap();

    assert_eq!(
        observation_id.as_str(),
        "sha256:4e5ae91609b4283d729be77ec99bd46b3ad77ffaa377d022d2698b3ec96187ab"
    );
    assert_eq!(observation_id, idempotency_key);

    let first: Value = serde_json::from_str(r#"{"z":2,"nested":{"b":2,"a":1},"a":1}"#).unwrap();
    let reordered: Value = serde_json::from_str(r#"{"a":1,"nested":{"a":1,"b":2},"z":2}"#).unwrap();
    let first_ref = PayloadReferenceV1::for_payload(&first).unwrap();
    let reordered_ref = PayloadReferenceV1::for_payload(&reordered).unwrap();

    assert_eq!(first_ref.digest(), reordered_ref.digest());
    assert_eq!(first_ref.byte_len(), reordered_ref.byte_len());
    assert_eq!(
        durable(material.clone(), first).canonical_payload_bytes(),
        durable(material, reordered).canonical_payload_bytes()
    );
}

#[test]
fn claude_source_identity_names_its_provider() {
    let material = profile_material();
    let wire = serde_json::to_value(&material).unwrap();

    assert_eq!(wire["source"]["provider"], "claude");
    assert_eq!(wire["source"]["session_id"], "session.fixture");
    assert!(wire.get("ordering_domain").is_none());
    assert_eq!(wire["native_record_id"], "record.fixture");
    assert_eq!(
        CanonicalObservationIdV1::derive(&material)
            .unwrap()
            .as_str(),
        "sha256:4e5ae91609b4283d729be77ec99bd46b3ad77ffaa377d022d2698b3ec96187ab"
    );
}

#[test]
fn native_record_identity_is_independent_of_generation_and_ordering_position() {
    let source = provider_source("opencode", "session.fixture");
    let native_record_id = ObservationId::new("message.fixture").unwrap();
    let identity = |generation, start, end| {
        ObservationIdentityMaterialV1::for_native_record(
            source.clone(),
            ObservationScopeV1::Profile,
            ObservationSourceGenerationV1::new(generation).unwrap(),
            ObservationSourceRangeV1::new(start, end).unwrap(),
            ObservationOrderingDomainV1::SqliteRowId,
            native_record_id.clone(),
        )
        .unwrap()
    };

    let first = identity(1, 10, 11);
    let relocated = identity(2, 40, 41);
    assert_eq!(
        CanonicalObservationIdV1::derive(&first).unwrap(),
        CanonicalObservationIdV1::derive(&relocated).unwrap()
    );

    let wire = serde_json::to_value(&first).unwrap();
    assert_eq!(wire["ordering_domain"], "sqlite_row_id");
    assert_eq!(wire["native_record_id"], "message.fixture");

    let payload = PayloadReferenceV1::for_payload(&json!({"message": "safe"})).unwrap();
    let receipt = CanonicalClaudeSanitizationReceiptMaterialV1::for_durable_payload(
        &first,
        ComponentVersion::new("privacy.observation-record.v1").unwrap(),
        SanitizerDispositionV1::Accepted,
        &[9; 32],
        &payload,
    )
    .unwrap()
    .derive_receipt_ref()
    .unwrap();
    assert!(
        receipt
            .receipt_id()
            .as_str()
            .starts_with("privacy.observation.v1.")
    );
}

#[test]
fn positional_occurrence_disambiguation_binds_base_identity_and_exact_range() {
    let base = ObservationId::new("cursor.native.sha256:fixture").unwrap();
    let other = ObservationId::new("cursor.native.sha256:other").unwrap();
    let first =
        ObservationPositionalOccurrenceV1::new(ObservationSourceRangeV1::new(10, 20).unwrap());
    let repeated =
        ObservationPositionalOccurrenceV1::new(ObservationSourceRangeV1::new(30, 40).unwrap());

    assert_eq!(
        serde_json::to_value(first.disambiguate(&base).unwrap()).unwrap(),
        serde_json::json!(
            "sha256:5373fbe5d37c41b8b4c322477e57a866a77ad5450e82c6dcf4c5cf4d46a2d0d5"
        )
    );
    assert_ne!(
        first.disambiguate(&base).unwrap(),
        repeated.disambiguate(&base).unwrap()
    );
    assert_ne!(
        first.disambiguate(&base).unwrap(),
        first.disambiguate(&other).unwrap()
    );
}

#[test]
fn claude_native_identity_binds_source_and_ignores_byte_position() {
    let native_record_id = ObservationId::new("message.fixture").unwrap();
    let identity = |source_key: &str, generation, start, end| {
        ObservationIdentityMaterialV1::for_native_record(
            ObservationSourceIdentityV1::for_source(
                SessionId::new("session.fixture").unwrap(),
                SessionId::new(source_key).unwrap(),
            )
            .unwrap(),
            ObservationScopeV1::Profile,
            ObservationSourceGenerationV1::new(generation).unwrap(),
            ObservationSourceRangeV1::new(start, end).unwrap(),
            ObservationOrderingDomainV1::FileBytes,
            native_record_id.clone(),
        )
        .unwrap()
    };

    let original = identity("source.original", 1, 10, 11);
    let relocated = identity("source.original", 2, 40, 41);
    assert_eq!(
        CanonicalObservationIdV1::derive(&original)
            .unwrap()
            .as_str(),
        "sha256:b50a6d51faec402da52063dd6aa39954006dcba28b61aa12055c3c40098ba795"
    );
    assert_eq!(
        CanonicalObservationIdV1::derive(&relocated)
            .unwrap()
            .as_str(),
        "sha256:b50a6d51faec402da52063dd6aa39954006dcba28b61aa12055c3c40098ba795"
    );
    assert_eq!(
        CanonicalObservationIdV1::derive(&identity("source.relocated", 2, 40, 41))
            .unwrap()
            .as_str(),
        "sha256:871c420c9ffff6b78a393028e621539619515009b90543e59e20d1341c6a4795"
    );

    let other_session = ObservationIdentityMaterialV1::for_native_record(
        ObservationSourceIdentityV1::for_source(
            SessionId::new("session.other").unwrap(),
            SessionId::new("source.relocated").unwrap(),
        )
        .unwrap(),
        ObservationScopeV1::Profile,
        ObservationSourceGenerationV1::new(2).unwrap(),
        ObservationSourceRangeV1::new(40, 41).unwrap(),
        ObservationOrderingDomainV1::FileBytes,
        native_record_id,
    )
    .unwrap();
    assert_ne!(
        CanonicalObservationIdV1::derive(&original).unwrap(),
        CanonicalObservationIdV1::derive(&other_session).unwrap()
    );

    let other_record = ObservationIdentityMaterialV1::for_native_record(
        original.source().clone(),
        ObservationScopeV1::Profile,
        ObservationSourceGenerationV1::new(2).unwrap(),
        ObservationSourceRangeV1::new(40, 41).unwrap(),
        ObservationOrderingDomainV1::FileBytes,
        ObservationId::new("message.other").unwrap(),
    )
    .unwrap();
    assert_ne!(
        CanonicalObservationIdV1::derive(&original).unwrap(),
        CanonicalObservationIdV1::derive(&other_record).unwrap()
    );
}

#[test]
fn canonical_envelope_preserves_typed_facts_without_inventing_relations() {
    let range = ObservationSourceRangeV1::new(4, 5).unwrap();
    let envelope = CanonicalObservationEnvelopeV1::new(
        ProviderId::new("opencode").unwrap(),
        "message",
        ObservationId::new("message.fixture").unwrap(),
        CanonicalObservationRelationsV1::new(SessionId::new("session.fixture").unwrap())
            .with_message_id(ObservationId::new("message.fixture").unwrap()),
        vec![
            CanonicalObservationFactV1::Message {
                role: CanonicalMessageRoleV1::Assistant,
                content: json!({"text": "safe"}),
                model: Some("model.fixture".to_owned()),
                timestamp: Some(42),
            },
            CanonicalObservationFactV1::Reasoning {
                visibility: CanonicalReasoningVisibilityV1::Unavailable,
                content: None,
            },
        ],
        CanonicalObservationEvidenceV1::new(ObservationOrderingDomainV1::SqliteRowId, range)
            .with_native_sequence(5),
    )
    .unwrap();

    envelope.validate().unwrap();
    assert_eq!(envelope.provider().as_str(), "opencode");
    assert_eq!(envelope.evidence().range(), range);
    assert_eq!(
        envelope.relations().session_id().as_str(),
        "session.fixture"
    );
    assert_eq!(envelope.facts().len(), 2);
    assert!(
        serde_json::to_value(&envelope).unwrap()["relations"]
            .get("thread_id")
            .is_none()
    );
}

#[test]
fn canonical_session_fact_keeps_project_identity_separate_from_native_location() {
    let envelope = CanonicalObservationEnvelopeV1::new(
        ProviderId::new("opencode").unwrap(),
        "message",
        ObservationId::new("message.session-location").unwrap(),
        CanonicalObservationRelationsV1::new(SessionId::new("session.location").unwrap())
            .with_message_id(ObservationId::new("message.session-location").unwrap()),
        vec![
            CanonicalObservationFactV1::Session {
                project_path: Some("/workspace/project".to_owned()),
                location_path: Some("/workspace/project/.worktrees/feature".to_owned()),
                transcript_path: Some("/transcripts/session.jsonl".to_owned()),
                title: None,
                started_at: Some(10),
                ended_at: Some(20),
                source: Some("provider_store".to_owned()),
                native_source: None,
                profile: None,
                location_provenance: Some("profile_pin".to_owned()),
            },
            CanonicalObservationFactV1::Message {
                role: CanonicalMessageRoleV1::Assistant,
                content: json!({"text": "safe"}),
                model: None,
                timestamp: Some(20),
            },
        ],
        CanonicalObservationEvidenceV1::new(
            ObservationOrderingDomainV1::SqliteRowId,
            ObservationSourceRangeV1::new(1, 2).unwrap(),
        ),
    )
    .unwrap();

    let wire = serde_json::to_value(&envelope).unwrap();
    assert_eq!(wire["facts"][0]["project_path"], "/workspace/project");
    assert_eq!(
        wire["facts"][0]["location_path"],
        "/workspace/project/.worktrees/feature"
    );
    assert_eq!(
        wire["facts"][0]["transcript_path"],
        "/transcripts/session.jsonl"
    );
    let decoded: CanonicalObservationEnvelopeV1 = serde_json::from_value(wire).unwrap();
    decoded.validate().unwrap();
    assert_eq!(decoded, envelope);
}

#[test]
fn canonical_envelope_rejects_every_limit_overflow() {
    let empty = envelope_with_content(Value::String(String::new())).unwrap();
    let empty_bytes = serde_json::to_vec(&empty).unwrap().len();
    let byte_error = envelope_with_content(Value::String(
        "x".repeat(MAX_OBSERVATION_RECORD_BYTES - empty_bytes + 1),
    ))
    .unwrap_err();
    assert_eq!(
        byte_error,
        ObservationContractError::CanonicalEnvelopeTooLarge
    );

    let depth_error =
        envelope_with_content(nested_arrays(MAX_OBSERVATION_STRUCTURE_DEPTH - 3)).unwrap_err();
    assert_eq!(
        depth_error,
        ObservationContractError::CanonicalEnvelopeTooDeep
    );

    let base = envelope_with_content(Value::Null).unwrap();
    let base_values = json_structure_metrics(&serde_json::to_value(base).unwrap()).0;
    let values_error = envelope_with_content(Value::Array(vec![
        Value::Null;
        MAX_OBSERVATION_STRUCTURE_VALUES
            - base_values
            + 1
    ]))
    .unwrap_err();
    assert_eq!(
        values_error,
        ObservationContractError::CanonicalEnvelopeTooManyValues
    );

    let fact = CanonicalObservationFactV1::UncorrelatedUsage {
        input_tokens: None,
        output_tokens: None,
        cache_read_tokens: None,
        cache_write_tokens: None,
        reasoning_tokens: None,
        total_tokens: None,
        native_kind: "fixture_usage".to_string(),
        native_field: "fixture.usage".to_string(),
        missing_dimensions: std::collections::BTreeSet::from([
            tracedecay_domain::ProviderUsageContractDimensionV1::Model,
        ]),
    };
    let facts_error = CanonicalObservationEnvelopeV1::new(
        ProviderId::new("fixture-provider").unwrap(),
        "usage",
        ObservationId::new("usage.fixture").unwrap(),
        CanonicalObservationRelationsV1::new(SessionId::new("session.fixture").unwrap()),
        vec![fact; MAX_CANONICAL_OBSERVATION_FACTS_V1 + 1],
        CanonicalObservationEvidenceV1::new(
            ObservationOrderingDomainV1::FileBytes,
            ObservationSourceRangeV1::new(1, 2).unwrap(),
        ),
    )
    .unwrap_err();
    assert_eq!(facts_error, ObservationContractError::CanonicalFactsTooMany);
}

#[test]
fn workflow_lifecycle_facts_preserve_native_optional_evidence_and_legacy_wire() {
    let range = ObservationSourceRangeV1::new(8, 9).unwrap();
    let envelope = CanonicalObservationEnvelopeV1::new(
        ProviderId::new("fixture-provider").unwrap(),
        "workflow_event",
        ObservationId::new("workflow.fixture").unwrap(),
        CanonicalObservationRelationsV1::new(SessionId::new("session.workflow-fixture").unwrap()),
        vec![
            CanonicalObservationFactV1::WorkflowLifecycle {
                semantic_kind: CanonicalWorkflowSemanticKindV1::TodoList,
                provider_reference: Some("native-list.7".to_owned()),
                item_id: None,
                parent_reference: Some("native-plan.3".to_owned()),
                list_reference: None,
                state: Some("active".to_owned()),
                status: None,
                item_order: None,
                revision: Some("rev-a".to_owned()),
                event_sequence: Some(41),
                content: Some(json!({"title": "release checklist"})),
            },
            CanonicalObservationFactV1::WorkflowLifecycle {
                semantic_kind: CanonicalWorkflowSemanticKindV1::TodoItem,
                provider_reference: Some("native-item.9".to_owned()),
                item_id: Some("stable-item.9".to_owned()),
                parent_reference: None,
                list_reference: Some("native-list.7".to_owned()),
                state: None,
                status: Some("in_progress".to_owned()),
                item_order: Some(2),
                revision: None,
                event_sequence: None,
                content: Some(json!({"text": "publish artifacts"})),
            },
        ],
        CanonicalObservationEvidenceV1::new(ObservationOrderingDomainV1::DaemonSequence, range)
            .with_native_sequence(52),
    )
    .unwrap();

    let wire = serde_json::to_value(&envelope).unwrap();
    assert_eq!(wire["facts"][0]["semantic_kind"], "todo_list");
    assert_eq!(wire["facts"][1]["item_order"], 2);
    assert!(wire["facts"][0].get("item_id").is_none());
    assert!(wire["facts"][0].get("status").is_none());
    assert!(wire["facts"][1].get("state").is_none());
    assert!(wire["facts"][1].get("revision").is_none());
    let decoded: CanonicalObservationEnvelopeV1 = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(decoded, envelope);

    let legacy = json!({
        "version": 1,
        "provider": "fixture-provider",
        "native_record_kind": "workflow",
        "stable_record_id": "legacy.workflow.1",
        "relations": {"session_id": "session.workflow-fixture"},
        "facts": [{
            "kind": "workflow",
            "evidence_kind": "task",
            "reference": "legacy.task.1",
            "content": {"text": "legacy task"}
        }],
        "evidence": {
            "ordering_domain": "daemon_sequence",
            "range": {"start": 1, "end": 2}
        }
    });
    let legacy_decoded: CanonicalObservationEnvelopeV1 =
        serde_json::from_value(legacy.clone()).unwrap();
    assert_eq!(serde_json::to_value(legacy_decoded).unwrap(), legacy);
}

#[test]
fn canonical_envelope_rejects_visible_reasoning_without_content() {
    let range = ObservationSourceRangeV1::new(1, 2).unwrap();
    let error = CanonicalObservationEnvelopeV1::new(
        ProviderId::new("codex").unwrap(),
        "reasoning",
        ObservationId::new("reasoning.fixture").unwrap(),
        CanonicalObservationRelationsV1::new(SessionId::new("session.fixture").unwrap()),
        vec![CanonicalObservationFactV1::Reasoning {
            visibility: CanonicalReasoningVisibilityV1::Visible,
            content: None,
        }],
        CanonicalObservationEvidenceV1::new(ObservationOrderingDomainV1::FileBytes, range),
    )
    .unwrap_err();

    assert_eq!(error, ObservationContractError::InvalidReasoningVisibility);
}

#[test]
fn receipt_derivation_is_canonical_and_record_bound() {
    let identity = profile_material();
    let payload = PayloadReferenceV1::for_payload(&json!({"message": "safe"})).unwrap();
    let material = CanonicalClaudeSanitizationReceiptMaterialV1::for_durable_payload(
        &identity,
        ComponentVersion::new("sanitizer.fixture.v1").unwrap(),
        SanitizerDispositionV1::Accepted,
        &[7; 32],
        &payload,
    )
    .unwrap();
    let receipt = material.derive_receipt_ref().unwrap();

    assert_eq!(
        receipt.receipt_id().as_str(),
        "privacy.observation.v1.7016b849d0e17c2d81623d25732b3fef9ec87f7ab11413840eace15f2be5c3ef"
    );
    assert_eq!(receipt.sanitizer_version().as_str(), "sanitizer.fixture.v1");

    let changed_record = ObservationIdentityMaterialV1::for_native_record(
        source("session.fixture"),
        ObservationScopeV1::Profile,
        ObservationSourceGenerationV1::new(7).unwrap(),
        ObservationSourceRangeV1::new(12, 34).unwrap(),
        ObservationOrderingDomainV1::FileBytes,
        ObservationId::new("record.fixture.other").unwrap(),
    )
    .unwrap();
    let changed = CanonicalClaudeSanitizationReceiptMaterialV1::for_durable_payload(
        &changed_record,
        ComponentVersion::new("sanitizer.fixture.v1").unwrap(),
        SanitizerDispositionV1::Accepted,
        &[7; 32],
        &payload,
    )
    .unwrap()
    .derive_receipt_ref()
    .unwrap();
    assert_ne!(receipt.receipt_id(), changed.receipt_id());

    let changed_sensitivity =
        CanonicalClaudeSanitizationReceiptMaterialV1::for_durable_payload_with_sensitivity(
            &identity,
            ComponentVersion::new("sanitizer.fixture.v1").unwrap(),
            SanitizerDispositionV1::Accepted,
            SensitivityV1::Sensitive,
            &[7; 32],
            &payload,
        )
        .unwrap()
        .derive_receipt_ref()
        .unwrap();
    assert_ne!(receipt.receipt_id(), changed_sensitivity.receipt_id());
}

#[test]
fn durable_observation_wire_carries_one_identity_and_rejects_an_alias_field() {
    let observation = durable(profile_material(), json!({"message": "safe"}));
    let wire = serde_json::to_value(&observation).unwrap();

    assert_eq!(
        wire["observation_id"],
        observation.observation_id().as_str()
    );
    assert!(wire.get("idempotency_key").is_none());
    let decoded: DurableObservationV1 = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(decoded.observation_id(), observation.observation_id());

    let mut aliased = wire.clone();
    aliased["idempotency_key"] = wire["observation_id"].clone();
    let alias_error = serde_json::from_value::<DurableObservationV1>(aliased).unwrap_err();
    assert!(
        alias_error
            .to_string()
            .contains("unknown field `idempotency_key`"),
        "{alias_error}"
    );

    let mut mismatched = wire;
    mismatched["observation_id"] = json!(format!("sha256:{}", "0".repeat(64)));
    let mismatch = serde_json::from_value::<DurableObservationV1>(mismatched).unwrap_err();
    assert_eq!(
        mismatch.to_string(),
        "serialized observation identity does not match its source evidence"
    );
}

#[test]
fn scope_participates_in_identity_and_invalid_positions_are_rejected() {
    let profile = profile_material();
    let project = ObservationIdentityMaterialV1::for_native_record(
        source("session.fixture"),
        ObservationScopeV1::Project {
            project_id: ProjectId::new("project.fixture").unwrap(),
        },
        ObservationSourceGenerationV1::new(7).unwrap(),
        ObservationSourceRangeV1::new(12, 34).unwrap(),
        ObservationOrderingDomainV1::FileBytes,
        ObservationId::new("record.fixture").unwrap(),
    )
    .unwrap();

    assert_ne!(
        CanonicalObservationIdV1::derive(&profile).unwrap(),
        CanonicalObservationIdV1::derive(&project).unwrap()
    );
    assert_ne!(
        CanonicalObservationIdV1::derive(&profile).unwrap(),
        CanonicalObservationIdV1::derive(&project).unwrap()
    );
    assert_eq!(
        ObservationSourceGenerationV1::new(0)
            .unwrap_err()
            .to_string(),
        "observation source generation must be non-zero"
    );
    assert_eq!(
        ObservationSourceRangeV1::new(5, 5).unwrap_err().to_string(),
        "observation source range must be non-empty and increasing"
    );
    assert_eq!(
        ObservationSourceRangeV1::new(6, 5).unwrap_err().to_string(),
        "observation source range must be non-empty and increasing"
    );
}

#[test]
fn source_cursors_enforce_their_comparison_domain() {
    let generation = ObservationSourceGenerationV1::new(2).unwrap();
    let byte_cursor = |session: &str, scope, generation, offset| {
        ObservationSourceCursorV1::for_ordering(
            source(session),
            scope,
            generation,
            ObservationOrderingDomainV1::FileBytes,
            offset,
        )
        .unwrap()
    };
    let first = byte_cursor(
        "session.fixture",
        ObservationScopeV1::Profile,
        generation,
        10,
    );
    let later = byte_cursor(
        "session.fixture",
        ObservationScopeV1::Profile,
        generation,
        20,
    );

    assert_eq!(first.checked_cmp(&later).unwrap(), Ordering::Less);
    let row_cursor = ObservationSourceCursorV1::for_ordering(
        source("session.fixture"),
        ObservationScopeV1::Profile,
        generation,
        ObservationOrderingDomainV1::SqliteRowId,
        20,
    )
    .unwrap();
    assert_eq!(
        first.checked_cmp(&row_cursor),
        Err(ObservationContractError::CursorOrderingDomainMismatch)
    );
    assert!(
        first
            .checked_cmp(&byte_cursor(
                "session.other",
                ObservationScopeV1::Profile,
                generation,
                20,
            ))
            .is_err()
    );
    assert!(
        first
            .checked_cmp(&byte_cursor(
                "session.fixture",
                ObservationScopeV1::Project {
                    project_id: ProjectId::new("project.fixture").unwrap(),
                },
                generation,
                20,
            ))
            .is_err()
    );
    assert!(
        first
            .checked_cmp(&byte_cursor(
                "session.fixture",
                ObservationScopeV1::Profile,
                ObservationSourceGenerationV1::new(3).unwrap(),
                20,
            ))
            .is_err()
    );
}

#[test]
fn source_cursor_resume_checkpoints_round_trip_without_breaking_legacy_json() {
    let legacy = ObservationSourceCursorV1::for_ordering(
        source("session.fixture"),
        ObservationScopeV1::Profile,
        ObservationSourceGenerationV1::new(2).unwrap(),
        ObservationOrderingDomainV1::FileBytes,
        20,
    )
    .unwrap();
    let legacy_json = serde_json::to_value(&legacy).unwrap();
    assert!(legacy_json.get("file_identity").is_none());
    assert!(legacy_json.get("resume_fingerprint").is_none());
    let legacy_round_trip: ObservationSourceCursorV1 = serde_json::from_value(legacy_json).unwrap();
    assert_eq!(legacy_round_trip.file_identity(), None);
    assert_eq!(legacy_round_trip.resume_fingerprint(), None);

    let checkpoint = legacy.with_resume_checkpoint(41, 73);
    let checkpoint_json = serde_json::to_value(&checkpoint).unwrap();
    assert_eq!(checkpoint_json["file_identity"], 41);
    assert_eq!(checkpoint_json["resume_fingerprint"], 73);
    let round_trip: ObservationSourceCursorV1 = serde_json::from_value(checkpoint_json).unwrap();
    assert_eq!(round_trip, checkpoint);
}

#[test]
fn receipts_and_durable_observations_enforce_sanitization_binding() {
    let payload = json!({"message": "safe"});
    let payload_ref = PayloadReferenceV1::for_payload(&payload).unwrap();

    assert_eq!(
        SanitizationReceiptV1::new(
            receipt_ref(),
            SanitizerDispositionV1::Accepted,
            SensitivityV1::Unclassified,
            Some(payload_ref.clone()),
        )
        .unwrap_err()
        .to_string(),
        "unclassified content cannot cross the durable boundary"
    );
    assert_eq!(
        SanitizationReceiptV1::new(
            receipt_ref(),
            SanitizerDispositionV1::Accepted,
            SensitivityV1::Secret,
            Some(payload_ref.clone()),
        )
        .unwrap_err()
        .to_string(),
        "secret content cannot be accepted without redaction"
    );

    for disposition in [
        SanitizerDispositionV1::Rejected,
        SanitizerDispositionV1::Quarantined,
    ] {
        assert_eq!(
            SanitizationReceiptV1::new(
                receipt_ref(),
                disposition,
                SensitivityV1::Sensitive,
                Some(payload_ref.clone()),
            )
            .unwrap_err()
            .to_string(),
            "rejected or quarantined content cannot carry a payload reference"
        );

        let receipt =
            SanitizationReceiptV1::new(receipt_ref(), disposition, SensitivityV1::Sensitive, None)
                .unwrap();
        assert_eq!(
            DurableObservationV1::new(
                profile_material(),
                receipt,
                RetentionClass::new("transcript.fixture").unwrap(),
                payload.clone(),
            )
            .unwrap_err()
            .to_string(),
            "rejected or quarantined content cannot carry a payload reference"
        );
    }

    for mismatched in [
        json!({"message": "nope"}),
        json!({"message": "longer value"}),
    ] {
        assert_eq!(
            DurableObservationV1::new(
                profile_material(),
                accepted_receipt(&payload),
                RetentionClass::new("transcript.fixture").unwrap(),
                mismatched,
            )
            .unwrap_err()
            .to_string(),
            "sanitization receipt does not bind the durable payload"
        );
    }
}

#[test]
fn durable_round_trip_preserves_unknown_provider_evidence_and_canonical_bytes() {
    let payload = json!({
        "kind": "assistant",
        "provider_evidence": {
            "future_field": [1, {"opaque": true}],
            "claude_extension": {"nested": "preserved"}
        },
        "text": "sanitized"
    });
    let payload_reference = PayloadReferenceV1::for_payload(&payload).unwrap();
    let observation = durable(profile_material(), payload.clone());
    let canonical = observation.canonical_payload_bytes().unwrap();
    let encoded = serde_json::to_vec(&observation).unwrap();
    let decoded: DurableObservationV1 = serde_json::from_slice(&encoded).unwrap();

    assert_eq!(decoded.identity(), observation.identity());
    assert_eq!(decoded.receipt(), observation.receipt());
    assert_eq!(decoded.retention_class(), observation.retention_class());
    assert_eq!(decoded.payload(), &payload);
    assert_eq!(decoded.canonical_payload_bytes().unwrap(), canonical);
    assert_eq!(
        PayloadReferenceV1::for_payload(decoded.payload())
            .unwrap()
            .digest(),
        payload_reference.digest()
    );
    assert_eq!(
        decoded.payload()["provider_evidence"],
        payload["provider_evidence"]
    );
}

#[test]
fn collision_classification_distinguishes_duplicates_collisions_and_new_identity() {
    let material = profile_material();
    let first_payload: Value = serde_json::from_str(r#"{"b":2,"a":1}"#).unwrap();
    let reordered_payload: Value = serde_json::from_str(r#"{"a":1,"b":2}"#).unwrap();
    let existing = durable(material.clone(), first_payload);
    let exact_retry = durable(material.clone(), reordered_payload);
    let collision = durable(material, json!({"a": 1, "b": 3}));
    let distinct = durable(
        ObservationIdentityMaterialV1::for_native_record(
            source("session.fixture"),
            ObservationScopeV1::Profile,
            ObservationSourceGenerationV1::new(7).unwrap(),
            ObservationSourceRangeV1::new(34, 56).unwrap(),
            ObservationOrderingDomainV1::FileBytes,
            ObservationId::new("record.fixture.distinct").unwrap(),
        )
        .unwrap(),
        json!({"a": 1, "b": 2}),
    );

    assert_eq!(
        classify_observation_collision(&existing, &exact_retry),
        ObservationCollisionOutcomeV1::ExactDuplicate
    );
    assert_eq!(
        classify_observation_collision(&existing, &collision),
        ObservationCollisionOutcomeV1::IdentityCollision
    );
    assert_eq!(
        classify_observation_collision(&existing, &distinct),
        ObservationCollisionOutcomeV1::Distinct
    );
}

#[test]
fn the_live_observation_derivation_is_pinned() {
    let observation = durable(native_identity_fixture(), json!({"text": "sanitized"}));
    assert_eq!(
        observation.observation_id().as_str(),
        "sha256:cac334f99addb831704dcb08e025e94b0a301afa447b8a827f7ef51939e1ff2d"
    );

    let mut historical = serde_json::to_value(&observation).unwrap();
    historical["observation_id"] =
        json!("sha256:efd99c7fd87f4ad156b40f16d982d18511ebfb708afc140f9f67e63e0c73f5ba");
    let error = serde_json::from_value::<DurableObservationV1>(historical).unwrap_err();
    assert_eq!(
        error.to_string(),
        "serialized observation identity does not match its source evidence"
    );
}

fn native_identity_fixture() -> ObservationIdentityMaterialV1 {
    ObservationIdentityMaterialV1::for_native_record(
        ObservationSourceIdentityV1::for_source(
            SessionId::new("session.fixture").unwrap(),
            SessionId::new("source.fixture").unwrap(),
        )
        .unwrap(),
        ObservationScopeV1::Profile,
        ObservationSourceGenerationV1::new(3).unwrap(),
        ObservationSourceRangeV1::new(10, 11).unwrap(),
        ObservationOrderingDomainV1::FileBytes,
        ObservationId::new("message.fixture").unwrap(),
    )
    .unwrap()
}

#[test]
fn tool_result_fact_records_token_count_and_cut() {
    let envelope = CanonicalObservationEnvelopeV1::new(
        ProviderId::new("fixture-provider").unwrap(),
        "message",
        ObservationId::new("message.tool-result").unwrap(),
        CanonicalObservationRelationsV1::new(SessionId::new("session.fixture").unwrap()),
        vec![CanonicalObservationFactV1::tool_result(
            Some(ObservationId::new("call-1").unwrap()),
            json!("served body"),
            Some(true),
            Some(7),
            Some(true),
        )],
        CanonicalObservationEvidenceV1::new(
            ObservationOrderingDomainV1::SnapshotOrder,
            ObservationSourceRangeV1::new(1, 2).unwrap(),
        ),
    )
    .unwrap();

    let wire = serde_json::to_value(&envelope).unwrap();
    assert_eq!(wire["facts"][0]["kind"], "tool_result");
    assert_eq!(wire["facts"][0]["token_count"], 7);
    assert_eq!(wire["facts"][0]["cut"], true);
    let decoded: CanonicalObservationEnvelopeV1 = serde_json::from_value(wire).unwrap();
    decoded.validate().unwrap();
    assert_eq!(decoded, envelope);

    let legacy = json!({
        "kind": "tool_result",
        "content": "old",
        "success": true
    });
    let fact: CanonicalObservationFactV1 = serde_json::from_value(legacy).unwrap();
    match fact {
        CanonicalObservationFactV1::ToolResult {
            token_count, cut, ..
        } => {
            assert_eq!(token_count, None);
            assert_eq!(cut, None);
        }
        other => panic!("expected tool_result, got {other:?}"),
    }
}

#[test]
fn tool_result_visible_text_unwraps_mcp_envelopes() {
    assert_eq!(
        tool_result_visible_text(&json!({"content": [{"type": "text", "text": "hello"}]}))
            .as_deref(),
        Some("hello")
    );
    assert_eq!(
        tool_result_output_cut_state(&json!({"truncated": true, "preview": "x"})),
        Some(true)
    );
    assert_eq!(
        tool_result_output_cut_state(&json!("# Truncated Response\n\npreview")),
        Some(true)
    );
    assert_eq!(tool_result_output_cut_state(&json!("plain result")), None);
    assert_eq!(
        tool_result_output_cut_state(&json!({"truncated": false, "preview": "x"})),
        Some(false)
    );
    // Truncation evidence inside output fields beats a complete marker.
    assert_eq!(
        tool_result_output_cut_state(
            &json!({"truncated": false, "content": "# Truncated Response\n\npreview"})
        ),
        Some(true)
    );
    // A source read whose text merely mentions truncation is not evidence.
    assert_eq!(
        tool_result_output_cut_state(&json!("// handle truncated output here\nfn parse() {}")),
        None
    );
}

#[test]
fn tool_result_cut_state_distinguishes_host_warnings_from_returned_text() {
    assert_eq!(
        tool_result_output_cut_state(&json!(
            "Warning: truncated output (original token count: 6923)\nfirst page"
        )),
        Some(true)
    );
    for output in [
        "The parser handles truncated output in the next branch.",
        "fn warn() { log::warn!(\"output was truncated\"); }",
        "host_warning.rs:14\nWarning: truncated output (original token count: 6923)",
        "Warning: the parser handles truncated output after validation.",
    ] {
        assert_eq!(tool_result_output_cut_state(&json!(output)), None);
    }
}

#[test]
fn tool_result_cut_state_preserves_nested_truncation_evidence() {
    assert_eq!(
        tool_result_output_cut_state(&json!({
            "truncated": false,
            "content": [{
                "type": "text",
                "text": "# Truncated Response\n\nfirst page"
            }]
        })),
        Some(true)
    );
}
