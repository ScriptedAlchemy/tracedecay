use tracedecay_domain::{
    CoverageStateV1, DeliveryEventClassV1, DeliveryFanout, DeliverySurfaceFamilyV1,
    DurationBucketV1, GitIntegrationTransition, GitStackDrift, IntegrationOperationKindV1,
    IntegrationOwnerReceiptV1, IntegrationPhaseV1, IntegrationResultV1, IntegrationScopeClassV1,
    IntervalStateV1, ObservabilityPayloadV1, StackDriftKindV1,
};

#[test]
fn retained_git_and_delivery_payloads_validate_and_round_trip() {
    let integration = GitIntegrationTransition {
        phase: IntegrationPhaseV1::NativeIntegratedObserved,
        result: IntegrationResultV1::Succeeded,
        operation: IntegrationOperationKindV1::FastForward,
        source_scope: IntegrationScopeClassV1::Worktree,
        target_scope: IntegrationScopeClassV1::Repository,
        dependency_commits_eligible: 2,
        dependency_commits_observed: 2,
        required_checks_eligible: 1,
        required_checks_observed: 1,
        owner_receipt: IntegrationOwnerReceiptV1::NativeGitObservation,
        coverage: CoverageStateV1::Known,
        local_anchor_refs: vec!["anchor:integration".into()],
    };
    integration.validate().unwrap();
    let payload = ObservabilityPayloadV1::GitIntegrationTransition(integration);
    assert_eq!(
        payload.event_kind(),
        "git.integration.transition.observed.v1"
    );
    let encoded = serde_json::to_vec(&payload).unwrap();
    assert_eq!(
        serde_json::from_slice::<ObservabilityPayloadV1>(&encoded).unwrap(),
        payload
    );

    let drift = GitStackDrift {
        kind: StackDriftKindV1::BaseAdvanced,
        state: IntervalStateV1::Closed,
        first_observed_micros: 10,
        terminal_micros: Some(20),
        age_bucket: DurationBucketV1::Under1m,
        coverage: CoverageStateV1::Known,
    };
    drift.validate().unwrap();
    let payload = ObservabilityPayloadV1::GitStackDrift(drift);
    assert_eq!(payload.event_kind(), "git.stack_drift.observed.v1");
    let encoded = serde_json::to_vec(&payload).unwrap();
    assert_eq!(
        serde_json::from_slice::<ObservabilityPayloadV1>(&encoded).unwrap(),
        payload
    );

    let fanout = DeliveryFanout {
        event_class: DeliveryEventClassV1::OperationTerminal,
        surface: DeliverySurfaceFamilyV1::Mcp,
        eligible: 3,
        attempted: 3,
        delivered: 2,
        deduplicated: 0,
        dropped: 1,
        unknown: 0,
    };
    fanout.validate().unwrap();
    let payload = ObservabilityPayloadV1::DeliveryFanout(fanout);
    assert_eq!(payload.event_kind(), "work.delivery_fanout.observed.v1");
    let encoded = serde_json::to_vec(&payload).unwrap();
    assert_eq!(
        serde_json::from_slice::<ObservabilityPayloadV1>(&encoded).unwrap(),
        payload
    );
}

#[test]
fn retained_payload_limits_and_interval_boundaries_fail_closed() {
    let too_many_anchors = GitIntegrationTransition {
        phase: IntegrationPhaseV1::Ready,
        result: IntegrationResultV1::Unknown,
        operation: IntegrationOperationKindV1::Unknown,
        source_scope: IntegrationScopeClassV1::Unknown,
        target_scope: IntegrationScopeClassV1::Unknown,
        dependency_commits_eligible: 0,
        dependency_commits_observed: 0,
        required_checks_eligible: 0,
        required_checks_observed: 0,
        owner_receipt: IntegrationOwnerReceiptV1::None,
        coverage: CoverageStateV1::Known,
        local_anchor_refs: (0..9).map(|index| format!("anchor:{index}")).collect(),
    };
    assert_eq!(too_many_anchors.validate(), Err("local_anchor_refs"));

    let impossible_fanout = DeliveryFanout {
        event_class: DeliveryEventClassV1::OperationTerminal,
        surface: DeliverySurfaceFamilyV1::Mcp,
        eligible: 2,
        attempted: 3,
        delivered: 2,
        deduplicated: 0,
        dropped: 0,
        unknown: 0,
    };
    assert_eq!(impossible_fanout.validate(), Err("delivery_fanout_counts"));

    let open_with_terminal = GitStackDrift {
        kind: StackDriftKindV1::HeadAdvanced,
        state: IntervalStateV1::Open,
        first_observed_micros: 10,
        terminal_micros: Some(11),
        age_bucket: DurationBucketV1::Under1m,
        coverage: CoverageStateV1::Known,
    };
    assert_eq!(open_with_terminal.validate(), Err("stack_drift_interval"));

    let closed_before_open = GitStackDrift {
        state: IntervalStateV1::Closed,
        terminal_micros: Some(9),
        ..open_with_terminal
    };
    assert_eq!(closed_before_open.validate(), Err("stack_drift_interval"));
}
