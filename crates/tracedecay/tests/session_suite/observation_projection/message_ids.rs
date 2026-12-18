use super::*;

/// A Claude row projects under its `uuid`; a row without one falls back to the
/// host's positional `session:offset` record id.
#[tokio::test]
async fn claude_row_uuid_or_positional_record_id_is_the_message_id() {
    let tmp = TempDir::new().unwrap();
    let runtime = profile_runtime(&tmp).await;
    let store = runtime
        .observation_store(HostAdmissionScope::Profile)
        .unwrap();
    let mut with_uuid = claude_records::assistant_record("row uuid body");
    with_uuid["uuid"] = Value::from("row-uuid");
    persist(
        &store,
        observation("session-record-ids", 0, 100, "receipt.row-uuid", with_uuid),
        None,
    )
    .await;
    persist(
        &store,
        observation(
            "session-record-ids",
            100,
            200,
            "receipt.positional",
            claude_records::assistant_record("positional body"),
        ),
        Some(cursor("session-record-ids", 100)),
    )
    .await;
    drain_projection_queue(&store).await;

    assert_eq!(
        projection_output_ids(&projection_provenance_rows(&tmp).await),
        ["row-uuid", "session-record-ids:100"]
    );
}
