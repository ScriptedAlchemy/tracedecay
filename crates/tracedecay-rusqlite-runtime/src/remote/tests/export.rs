use super::*;

fn column(page: &RemoteNodeExportPageV1, name: &str) -> usize {
    page.columns
        .iter()
        .position(|column| column == name)
        .unwrap_or_else(|| panic!("{} exports column {name}", page.table))
}

#[test]
fn node_export_pages_every_stored_cell_verbatim_without_decrypting() {
    let fixture = fixture();
    let storage = storage(&fixture);
    publish_writer(&storage, &writer());
    let captured = storage.capture_pending(&admitted()).unwrap();

    let first = storage
        .export_records_page("remote_spool_frames", 0, 1)
        .unwrap();
    assert_eq!(first.table, "remote_spool_frames");
    assert_eq!(first.rows.len(), 1);
    let row = &first.rows[0];
    assert_eq!(
        row.cells[column(&first, "event_id")],
        RemoteNodeExportCellV1::Text(captured.event_id.clone())
    );
    assert_eq!(
        row.cells[column(&first, "state")],
        RemoteNodeExportCellV1::Text("pending".to_owned())
    );
    let stored = query(
        &fixture.handle,
        "SELECT ciphertext FROM remote_spool_frames WHERE event_id = ?1",
        vec![text(&captured.event_id)],
    )
    .unwrap();
    let ExactSqlValue::Blob(bytes) = &stored.rows[0].values[0] else {
        panic!("the spool stores ciphertext as a blob");
    };
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    assert_eq!(
        row.cells[column(&first, "ciphertext")],
        RemoteNodeExportCellV1::BlobHex(hex),
        "the export carries the stored ciphertext, never a decrypted payload"
    );

    // A full page names its resume point; the page after it is terminal.
    assert_eq!(first.next_after_rowid, Some(row.rowid));
    let rest = storage
        .export_records_page("remote_spool_frames", row.rowid, 1)
        .unwrap();
    assert!(rest.rows.is_empty());
    assert_eq!(rest.next_after_rowid, None);

    for table in remote_node_export_tables() {
        let page = storage
            .export_records_page(table, 0, MAX_REMOTE_NODE_EXPORT_PAGE_ROWS)
            .unwrap();
        assert!(
            page.rows
                .iter()
                .all(|row| row.cells.len() == page.columns.len())
        );
    }
    let contract = storage
        .export_records_page("remote_store_contract", 0, 10)
        .unwrap();
    assert_eq!(
        contract.rows[0].cells[column(&contract, "contract_id")],
        RemoteNodeExportCellV1::Text("tracedecay.remote-node.final-v2".to_owned())
    );
}

#[test]
fn node_export_survives_restart_and_reads_the_same_rows() {
    let fixture = fixture();
    let storage_before = storage(&fixture);
    publish_writer(&storage_before, &writer());
    storage_before.capture_pending(&admitted()).unwrap();
    let before = storage_before
        .export_records_page("remote_spool_frames", 0, MAX_REMOTE_NODE_EXPORT_PAGE_ROWS)
        .unwrap();
    drop(storage_before);

    let fixture = restarted(fixture);
    let after = storage(&fixture)
        .export_records_page("remote_spool_frames", 0, MAX_REMOTE_NODE_EXPORT_PAGE_ROWS)
        .unwrap();
    assert_eq!(after, before);
}

#[test]
fn node_export_refuses_unknown_tables_and_invalid_pages() {
    let fixture = fixture();
    let storage = storage(&fixture);
    for (table, after_rowid, limit) in [
        ("observations", 0, 1),
        ("remote_spool_frames; DELETE FROM remote_enrollments", 0, 1),
        ("remote_spool_frames", -1, 1),
        ("remote_spool_frames", 0, 0),
        (
            "remote_spool_frames",
            0,
            MAX_REMOTE_NODE_EXPORT_PAGE_ROWS + 1,
        ),
    ] {
        assert_eq!(
            storage
                .export_records_page(table, after_rowid, limit)
                .unwrap_err(),
            RemoteNodeExportErrorV1::InvalidRequest,
            "{table} after {after_rowid} limit {limit}"
        );
    }
}
