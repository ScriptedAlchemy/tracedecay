use crate::AnalyticsEventInsert;
use crate::tests::harness::RegisteredGlobalDbHarness;

const DAY: i64 = 86_400;

fn fanout_event(scope: &str, hint_id: &str, timestamp: i64) -> AnalyticsEventInsert {
    AnalyticsEventInsert {
        provider: "tracedecay-observability".to_owned(),
        project_id: scope.to_owned(),
        session_id: None,
        timestamp,
        event_kind: "work.delivery_fanout.observed.v1".to_owned(),
        hook_name: None,
        tool_name: None,
        tool_category: None,
        skill_name: None,
        hint_category: None,
        hint_id: Some(hint_id.to_owned()),
        outcome: Some("succeeded".to_owned()),
        metadata_json: Some(r#"{"retention_class":"local_rollup395d"}"#.to_owned()),
    }
}

/// Existing stores keep dirty-day markers from the trigger. Retention expires
/// them past the rollup horizon and keeps the newer ones.
#[tokio::test]
async fn observability_retention_expires_dirty_days_past_the_rollup_horizon_only() {
    let harness = RegisteredGlobalDbHarness::open("observability-rollup-retention").await;
    for (hint_id, timestamp) in [("fanout:old", 5 * DAY + 1), ("fanout:new", 20 * DAY + 1)] {
        harness
            .registered
            .append_observability_event(&fanout_event("scope:rollup", hint_id, timestamp))
            .await
            .expect("append delivery fanout");
    }

    // The rollup horizon is 395 days, so day 11 is the first retained day.
    let receipt = harness
        .registered
        .prune_observability_events(406 * DAY)
        .await
        .expect("observability retention");
    assert_eq!(receipt.expired_rollups.expired_dirty_days, 1);
    assert_eq!(receipt.expired_rollup, 1);

    let repeat = harness
        .registered
        .prune_observability_events(406 * DAY)
        .await
        .expect("repeat observability retention");
    assert_eq!(repeat.expired_rollups.expired_dirty_days, 0);
}
