//! Async executor binding for the store-version ledger in
//! `tracedecay-rusqlite-runtime`.

use tracedecay_rusqlite_runtime::exact_sql::ExactSqlValue;
use tracedecay_rusqlite_runtime::schema_version::{self, SchemaRead, SchemaWrite};

use super::engine::{Error as EngineError, Executor, QueryExecutor, Value};

pub use tracedecay_rusqlite_runtime::schema_version::{
    GIT_CORRELATION_COMPONENT, GRAPH_COMPONENT, LCM_COMPONENT, SESSION_TEMPORAL_COMPONENT,
    SchemaVersionError, TABLE, WORKFLOW_INDEX_COMPONENT, read_version_sync,
};

struct EngineSchema<T>(T);

fn map_error(operation: &'static str, error: EngineError) -> SchemaVersionError {
    SchemaVersionError::Database {
        operation,
        message: error.to_string(),
        busy: error.is_busy_or_locked(),
    }
}

fn row_cells(row: &super::engine::Row) -> Result<Vec<ExactSqlValue>, SchemaVersionError> {
    let mut cells = Vec::new();
    loop {
        let index = i32::try_from(cells.len()).map_err(|_| SchemaVersionError::Database {
            operation: "read schema version",
            message: "schema version row is wider than an i32 column index".to_owned(),
            busy: false,
        })?;
        match row.get::<Value>(index) {
            Ok(value) => cells.push(ExactSqlValue::from(value)),
            Err(EngineError::InvalidColumn(_)) if !cells.is_empty() => return Ok(cells),
            Err(error) => return Err(map_error("read schema version", error)),
        }
    }
}

impl<T> SchemaRead for EngineSchema<&T>
where
    T: QueryExecutor + ?Sized,
{
    async fn schema_query(
        &self,
        sql: &str,
        params: &[ExactSqlValue],
    ) -> Result<Vec<Vec<ExactSqlValue>>, SchemaVersionError> {
        let params = params.iter().cloned().map(Value::from).collect::<Vec<_>>();
        let mut rows = self
            .0
            .query(sql, params)
            .await
            .map_err(|error| map_error("query schema version", error))?;
        let mut out = Vec::new();
        while let Some(row) = rows
            .next()
            .await
            .map_err(|error| map_error("query schema version", error))?
        {
            out.push(row_cells(&row)?);
        }
        Ok(out)
    }
}

impl<T> SchemaWrite for EngineSchema<&T>
where
    T: Executor + ?Sized,
{
    async fn schema_execute(
        &self,
        sql: &str,
        params: &[ExactSqlValue],
    ) -> Result<(), SchemaVersionError> {
        let params = params.iter().cloned().map(Value::from).collect::<Vec<_>>();
        self.0
            .execute(sql, params)
            .await
            .map(|_| ())
            .map_err(|error| map_error("write schema version", error))
    }

    async fn schema_execute_batch(&self, sql: &str) -> Result<(), SchemaVersionError> {
        self.0
            .execute_batch(sql)
            .await
            .map_err(|error| map_error("write schema version", error))
    }
}

pub async fn read_version(
    store: &(impl QueryExecutor + ?Sized),
    component: &str,
) -> Result<Option<i64>, SchemaVersionError> {
    schema_version::read_version(&EngineSchema(store), component).await
}

pub async fn record_version(
    store: &(impl Executor + ?Sized),
    component: &str,
    version: i64,
) -> Result<(), SchemaVersionError> {
    schema_version::record_version(&EngineSchema(store), component, version).await
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;
    use tracedecay_rusqlite_runtime::schema_version::{SchemaRead, SchemaWrite};

    use super::*;
    use crate::db::engine::TestConnection;

    #[test]
    fn engine_error_mapping_keeps_operation_message_and_busy_state() {
        let error = map_error("query schema version", EngineError::Busy);

        assert_eq!(
            error,
            SchemaVersionError::Database {
                operation: "query schema version",
                message: "SQLite runtime is busy".to_owned(),
                busy: true,
            }
        );
        assert!(error.is_busy());
    }

    #[tokio::test]
    async fn engine_conversions_preserve_values_and_row_order() {
        let directory = TempDir::new().expect("temp database directory");
        let connection = TestConnection::open(&directory.path().join("schema-values.db"));
        let schema = EngineSchema(&connection);

        schema
            .schema_execute_batch("CREATE TABLE ordered_values(id INTEGER NOT NULL)")
            .await
            .expect("create ordered values table");
        for id in [3_i64, 1, 2] {
            schema
                .schema_execute(
                    "INSERT INTO ordered_values(id) VALUES (?1)",
                    &[ExactSqlValue::Integer(id)],
                )
                .await
                .expect("insert ordered value");
        }
        let rows = schema
            .schema_query("SELECT id FROM ordered_values ORDER BY id", &[])
            .await
            .expect("ordered query");
        assert_eq!(
            rows,
            vec![
                vec![ExactSqlValue::Integer(1)],
                vec![ExactSqlValue::Integer(2)],
                vec![ExactSqlValue::Integer(3)],
            ]
        );
        let insertion_order = schema
            .schema_query("SELECT id FROM ordered_values ORDER BY rowid", &[])
            .await
            .expect("insertion-order query");
        assert_eq!(
            insertion_order,
            vec![
                vec![ExactSqlValue::Integer(3)],
                vec![ExactSqlValue::Integer(1)],
                vec![ExactSqlValue::Integer(2)],
            ]
        );

        let params = vec![
            ExactSqlValue::Null,
            ExactSqlValue::Integer(-7),
            ExactSqlValue::Real(1.5),
            ExactSqlValue::Text("héllo".to_owned()),
            ExactSqlValue::Blob(vec![0xff, 0x00]),
        ];
        schema
            .schema_execute_batch(
                "CREATE TABLE conversion_values (
                    null_value, integer_value, real_value, text_value, blob_value
                )",
            )
            .await
            .expect("create conversion table");
        schema
            .schema_execute(
                "INSERT INTO conversion_values VALUES (?1, ?2, ?3, ?4, ?5)",
                &params,
            )
            .await
            .expect("insert converted values");

        let rows = schema
            .schema_query(
                "SELECT null_value, integer_value, real_value, text_value, blob_value
                 FROM conversion_values",
                &[],
            )
            .await
            .expect("read converted values");
        assert_eq!(rows, vec![params]);
    }

    #[tokio::test]
    async fn engine_schema_version_round_trips_and_replaces_the_record() {
        let directory = TempDir::new().expect("temp database directory");
        let connection = TestConnection::open(&directory.path().join("schema-ledger.db"));

        assert_eq!(
            read_version(&connection, GRAPH_COMPONENT)
                .await
                .expect("absent version read"),
            None
        );
        record_version(&connection, GRAPH_COMPONENT, 40)
            .await
            .expect("first version record");
        assert_eq!(
            read_version(&connection, GRAPH_COMPONENT)
                .await
                .expect("recorded version read"),
            Some(40)
        );

        record_version(&connection, GRAPH_COMPONENT, 41)
            .await
            .expect("replacement version record");
        assert_eq!(
            read_version(&connection, GRAPH_COMPONENT)
                .await
                .expect("replaced version read"),
            Some(41)
        );
        assert_eq!(
            read_version(&connection, LCM_COMPONENT)
                .await
                .expect("sibling component read"),
            None
        );
    }

    #[tokio::test]
    async fn engine_schema_version_reports_unreadable_text_without_substitution() {
        let directory = TempDir::new().expect("temp database directory");
        let connection = TestConnection::open(&directory.path().join("unreadable-schema.db"));
        connection
            .execute_batch(
                "CREATE TABLE tracedecay_schema_version (
                    component TEXT PRIMARY KEY,
                    version INTEGER NOT NULL
                )",
            )
            .await
            .expect("create ledger");
        connection
            .execute(
                "INSERT INTO tracedecay_schema_version(component, version)
                 VALUES (?1, ?2)",
                ("graph", "forty"),
            )
            .await
            .expect("insert unreadable version");

        let error = read_version(&connection, GRAPH_COMPONENT)
            .await
            .expect_err("text version must not be accepted");
        assert_eq!(
            error,
            SchemaVersionError::Unreadable {
                component: GRAPH_COMPONENT.to_owned(),
                message: "expected an integer, found Text(\"forty\")".to_owned(),
            }
        );
        assert_eq!(
            error.to_string(),
            "schema version for 'graph' is unreadable: expected an integer, found Text(\"forty\")"
        );
    }
}
