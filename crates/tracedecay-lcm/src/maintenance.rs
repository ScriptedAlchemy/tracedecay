use std::collections::BTreeSet;

use tracedecay_runtime_core::db::engine::{QueryExecutor, params};

use super::{LCM_SCAN_PAGE_ROWS, LcmError};

/// Collects payload-metadata references through `rowid` keyset pages: the
/// whole `lcm_external_payloads` table exceeds what the `SQLite` runtime will
/// materialize for one query on a long-lived profile.
pub(super) async fn payload_metadata_refs_for_scope(
    conn: &(impl QueryExecutor + ?Sized),
    provider: &str,
    session_id: Option<&str>,
) -> Result<BTreeSet<String>, LcmError> {
    let mut refs = BTreeSet::new();
    let mut after_rowid = 0_i64;
    loop {
        let mut rows = conn
            .query(
                "SELECT payload_ref, rowid
                 FROM lcm_external_payloads
                 WHERE (?1 = 'all' OR provider = ?1)
                   AND (?2 IS NULL OR session_id = ?2)
                   AND rowid > ?3
                 ORDER BY rowid
                 LIMIT ?4",
                params![provider, session_id, after_rowid, LCM_SCAN_PAGE_ROWS],
            )
            .await?;
        let mut page_rows = 0_i64;
        while let Some(row) = rows.next().await? {
            refs.insert(row.get(0)?);
            after_rowid = row.get(1)?;
            page_rows += 1;
        }
        drop(rows);
        if page_rows < LCM_SCAN_PAGE_ROWS {
            return Ok(refs);
        }
    }
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;
    use tracedecay_runtime_core::db::engine::{TestConnection, params};

    use super::*;
    use crate::schema;

    async fn test_connection() -> (TempDir, TestConnection) {
        let directory = TempDir::new().expect("payload metadata tempdir");
        let conn = TestConnection::open(&directory.path().join("sessions.db"));
        conn.execute_batch(
            "CREATE TABLE sessions (
                 provider TEXT NOT NULL,
                 session_id TEXT NOT NULL,
                 project_key TEXT NOT NULL,
                 project_path TEXT NOT NULL,
                 PRIMARY KEY(provider, session_id)
             );",
        )
        .await
        .expect("create sessions table");
        schema::ensure_lcm_schema(&conn)
            .await
            .expect("create LCM schema");
        (directory, conn)
    }

    async fn insert_payload_ref(
        conn: &TestConnection,
        index: i64,
        provider: &str,
        session_id: &str,
    ) {
        conn.execute(
            "INSERT INTO lcm_external_payloads (
                 payload_ref, provider, session_id, message_id, kind,
                 content_hash, byte_count, char_count
             ) VALUES (?1, ?2, ?3, ?4, 'message', ?5, 1, 1)",
            params![
                format!("payload_{index:04}.payload"),
                provider,
                session_id,
                format!("message_{index:04}"),
                format!("hash_{index:04}"),
            ],
        )
        .await
        .expect("insert payload metadata");
    }

    #[tokio::test]
    async fn metadata_refs_page_by_rowid_and_filter_exact_scope() {
        const SESSION_ROWS: i64 = LCM_SCAN_PAGE_ROWS + 1;
        let (_directory, conn) = test_connection().await;
        conn.execute(
            "INSERT INTO sessions(provider, session_id, project_key, project_path)
             VALUES ('cursor', 'session-a', '/project', '/project'),
                    ('cursor', 'session-b', '/project', '/project'),
                    ('other-provider', 'session-a', '/project', '/project')",
            (),
        )
        .await
        .expect("insert sessions");

        conn.execute(
            &format!(
                r#"
                WITH RECURSIVE fixture(value) AS (
                    SELECT 0
                    UNION ALL
                    SELECT value + 1 FROM fixture WHERE value < {last_index}
                )
                INSERT INTO lcm_external_payloads (
                    payload_ref, provider, session_id, message_id, kind,
                    content_hash, byte_count, char_count
                )
                SELECT printf('payload_%04d.payload', value), 'cursor', 'session-a',
                       printf('message_%04d', value), 'message',
                       printf('hash_%04d', value), 1, 1
                FROM fixture"#,
                last_index = SESSION_ROWS - 1
            ),
            (),
        )
        .await
        .expect("insert paged session payload metadata");
        insert_payload_ref(&conn, SESSION_ROWS, "other-provider", "session-a").await;
        insert_payload_ref(&conn, SESSION_ROWS + 1, "cursor", "session-b").await;

        let session_refs = payload_metadata_refs_for_scope(&conn, "cursor", Some("session-a"))
            .await
            .expect("page session metadata refs");
        assert_eq!(session_refs.len(), SESSION_ROWS as usize);
        assert!(session_refs.contains("payload_0000.payload"));
        assert!(session_refs.contains(&format!("payload_{:04}.payload", SESSION_ROWS - 1)));

        let provider_refs = payload_metadata_refs_for_scope(&conn, "cursor", None)
            .await
            .expect("page provider metadata refs");
        assert_eq!(provider_refs.len(), SESSION_ROWS as usize + 1);

        let all_refs = payload_metadata_refs_for_scope(&conn, "all", None)
            .await
            .expect("page all metadata refs");
        assert_eq!(all_refs.len(), SESSION_ROWS as usize + 2);
        assert!(all_refs.contains("payload_0513.payload"));
        assert!(all_refs.contains("payload_0514.payload"));
    }
}
