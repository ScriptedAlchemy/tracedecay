use std::path::Path;

use tracedecay_runtime_core::db::engine::{Executor as _, Row, Value};

use super::{
    RegisteredGlobalDb, SavingsDay, SavingsTotal, global_db_operation_error,
    push_optional_analytics_filter,
};

// A reporting policy for gain, independent of the model or provider.
// Keep the original counterfactual available to audit and other readers.
const GAIN_BASELINE_CAP_TOKENS: u64 = 200_000;

impl RegisteredGlobalDb {
    #[tracing::instrument(
        name = "global_db.registered.accounting.upsert",
        level = "trace",
        skip_all
    )]
    pub async fn try_upsert_project_tokens(
        &self,
        project_path: &Path,
        tokens_saved: u64,
    ) -> tracedecay_domain::errors::Result<()> {
        let tokens_saved = i64::try_from(tokens_saved)
            .map_err(|error| global_db_operation_error("encode project token total", error))?;
        let path = super::project_path_alias_key(project_path);
        self.transact(async move |transaction| {
            transaction
                .execute(
                    "INSERT INTO projects (path, tokens_saved) VALUES (?1, ?2)
                     ON CONFLICT(path) DO UPDATE SET
                        tokens_saved = MAX(tokens_saved, excluded.tokens_saved)",
                    tracedecay_runtime_core::db::engine::params![path.as_str(), tokens_saved],
                )
                .await
                .map_err(|error| global_db_operation_error("update project token total", error))?;
            Ok(())
        })
        .await?
    }

    /// A project with no registry row has genuinely saved nothing, so an
    /// absent row is `Ok(0)`. Every other outcome is a failed read and stays
    /// an error rather than becoming that same zero.
    pub async fn try_get_project_tokens(&self, project_path: &Path) -> Result<u64, String> {
        self.try_tokens_saved(Some(project_path), "project").await
    }

    pub async fn try_global_tokens_saved(&self) -> Result<u64, String> {
        self.try_tokens_saved(None, "global").await
    }

    async fn try_tokens_saved(
        &self,
        project_path: Option<&Path>,
        scope: &str,
    ) -> Result<u64, String> {
        let path = project_path.map(super::project_path_alias_key);
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| format!("failed to open accounting snapshot: {error}"))?;
        let (sql, values) = tokens_saved_query(path.as_deref());
        let mut rows = snapshot
            .query(&sql, values)
            .await
            .map_err(|error| format!("failed to query {scope} tokens saved: {error}"))?;
        let row = rows
            .next()
            .await
            .map_err(|error| format!("failed to read {scope} tokens saved row: {error}"))?
            .ok_or_else(|| format!("{scope} tokens saved query returned no row"))?;
        let total = row
            .get::<i64>(0)
            .map_err(|error| format!("failed to decode {scope} tokens saved: {error}"))?;
        u64::try_from(total)
            .map_err(|_| format!("{scope} tokens saved cannot be negative: {total}"))
    }

    #[tracing::instrument(
        name = "global_db.registered.accounting.record",
        level = "trace",
        skip_all
    )]
    pub async fn try_record_savings(
        &self,
        project_path: &str,
        tool_name: &str,
        before_tokens: u64,
        after_tokens: u64,
        timestamp: i64,
    ) -> tracedecay_domain::errors::Result<()> {
        // SQLite's signed INTEGER cannot represent every u64. Refuse before
        // writing rather than wrapping a valid token count into a negative.
        let before_tokens = i64::try_from(before_tokens).map_err(|error| {
            global_db_operation_error("encode savings ledger before tokens", error)
        })?;
        let after_tokens = i64::try_from(after_tokens).map_err(|error| {
            global_db_operation_error("encode savings ledger after tokens", error)
        })?;
        let project_path = RegisteredGlobalDb::canonical_project_key(Path::new(project_path));
        let tool_name = tool_name.to_owned();
        self.transact(async move |transaction| {
            transaction
                .execute(
                    "INSERT INTO savings_ledger
                         (ts, project_path, tool_name, before_tokens, after_tokens)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    tracedecay_runtime_core::db::engine::params![
                        timestamp,
                        project_path.as_str(),
                        tool_name.as_str(),
                        before_tokens,
                        after_tokens
                    ],
                )
                .await
                .map_err(|error| global_db_operation_error("append savings ledger entry", error))?;
            Ok(())
        })
        .await?
    }

    /// Sums settled savings-ledger rows for an optional project path.
    /// A failed read stays an error instead of becoming a trustworthy zero.
    pub async fn sum_savings(
        &self,
        project: Option<&str>,
        since: i64,
    ) -> Result<SavingsTotal, String> {
        let project =
            project.map(|path| RegisteredGlobalDb::canonical_project_key(Path::new(path)));
        self.sum_savings_by_project_id(project.as_deref(), since)
            .await
    }

    /// Same aggregation for an already-resolved canonical project identity.
    /// Application read models use this to avoid reinterpreting identity as a path.
    pub async fn sum_savings_by_project_id(
        &self,
        project_id: Option<&str>,
        since: i64,
    ) -> Result<SavingsTotal, String> {
        self.savings_totals_with_watermark(project_id, since)
            .await
            .map(|(totals, _)| totals)
    }

    #[tracing::instrument(
        name = "global_db.registered.accounting.totals",
        level = "trace",
        skip_all
    )]
    pub async fn savings_totals_with_watermark(
        &self,
        project_id: Option<&str>,
        since: i64,
    ) -> Result<(SavingsTotal, i64), String> {
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| format!("failed to begin savings snapshot: {error}"))?;
        let (sql, values) = savings_scope_query("COALESCE(MAX(id), 0)", project_id, since);
        let mut rows = snapshot
            .query(&sql, values)
            .await
            .map_err(|error| format!("failed to query savings totals: {error}"))?;
        let row = rows
            .next()
            .await
            .map_err(|error| format!("failed to read savings totals: {error}"))?
            .ok_or_else(|| "savings totals query returned no row".to_string())?;
        let watermark = row
            .get::<i64>(0)
            .map_err(|error| format!("failed to decode savings watermark: {error}"))?;
        Ok((decode_savings(&row)?, watermark))
    }

    /// Per-day savings-ledger aggregation, newest day first. `Ok(vec![])` is
    /// the truthful "no settled rows in range"; snapshot, query, and decode
    /// failures stay errors instead of an empty history.
    pub async fn savings_history(
        &self,
        project: Option<&str>,
        since: i64,
    ) -> Result<Vec<SavingsDay>, String> {
        let project =
            project.map(|path| RegisteredGlobalDb::canonical_project_key(Path::new(path)));
        let snapshot = self
            .read_snapshot()
            .await
            .map_err(|error| format!("failed to begin savings history snapshot: {error}"))?;
        let (mut sql, values) =
            savings_scope_query("(ts / 86400) * 86400 AS day", project.as_deref(), since);
        sql.push_str(" GROUP BY day ORDER BY day DESC");
        let mut rows = snapshot
            .query(&sql, values)
            .await
            .map_err(|error| format!("failed to query savings history: {error}"))?;
        let mut history = Vec::new();
        while let Some(row) = rows
            .next()
            .await
            .map_err(|error| format!("failed to read savings history row: {error}"))?
        {
            let total = decode_savings(&row)?;
            history.push(SavingsDay {
                day: row
                    .get::<i64>(0)
                    .map_err(|error| format!("failed to decode savings history day: {error}"))?,
                saved_tokens: total.saved_tokens,
                calls: total.calls,
                capped_saved_tokens: total.capped_saved_tokens,
                baseline_calls: total.baseline_calls,
                capped_calls: total.capped_calls,
                baseline_cap_tokens: total.baseline_cap_tokens,
                hook_response_estimated_tokens: total.hook_response_estimated_tokens,
                hook_response_calls: total.hook_response_calls,
            });
        }
        Ok(history)
    }
}

fn decode_savings(row: &Row) -> Result<SavingsTotal, String> {
    let count = |index, label: &str| -> Result<u64, String> {
        let value = row
            .get::<i64>(index)
            .map_err(|error| format!("failed to decode {label}: {error}"))?;
        u64::try_from(value).map_err(|_| format!("{label} cannot be negative: {value}"))
    };
    let hook_response_calls = count(6, "hook response calls")?;
    Ok(SavingsTotal {
        saved_tokens: count(1, "raw savings")?,
        calls: count(2, "calls")?,
        capped_saved_tokens: count(3, "capped savings")?,
        baseline_calls: count(4, "baseline calls")?,
        capped_calls: count(5, "capped calls")?,
        baseline_cap_tokens: GAIN_BASELINE_CAP_TOKENS,
        hook_response_estimated_tokens: (hook_response_calls > 0)
            .then(|| count(7, "hook response tokens"))
            .transpose()?,
        hook_response_calls,
    })
}

fn tokens_saved_query(project_path: Option<&str>) -> (String, Vec<Value>) {
    let mut clauses = Vec::new();
    let mut values = Vec::new();
    push_optional_analytics_filter(&mut clauses, &mut values, "path", project_path);
    let sql = if clauses.is_empty() {
        "SELECT COALESCE(SUM(tokens_saved), 0) FROM projects".to_string()
    } else {
        format!(
            "SELECT COALESCE(SUM(tokens_saved), 0) FROM projects WHERE {}",
            clauses.join(" AND ")
        )
    };
    (sql, values)
}

fn savings_scope_query(
    first_column: &str,
    project_id: Option<&str>,
    since: i64,
) -> (String, Vec<Value>) {
    let mut clauses = Vec::new();
    let mut values = Vec::new();
    push_optional_analytics_filter(&mut clauses, &mut values, "project_path", project_id);
    values.push(Value::Integer(since));
    clauses.push(format!("ts >= ?{}", values.len()));
    // The same settled rows supply savings and hook costs, including history.
    let sql = format!(
        "SELECT {first_column},
                COALESCE(SUM(MAX(before_tokens - after_tokens, 0)), 0),
                COUNT(*),
                COALESCE(SUM(MAX(MIN(before_tokens, {cap}) - after_tokens, 0)), 0),
                COUNT(*) FILTER (WHERE before_tokens > 0),
                COUNT(*) FILTER (WHERE before_tokens > {cap}),
                COUNT(*) FILTER (WHERE tool_name = 'tracedecay_hook_runtime'),
                SUM(after_tokens) FILTER (WHERE tool_name = 'tracedecay_hook_runtime')
         FROM savings_ledger WHERE {}",
        clauses.join(" AND "),
        cap = GAIN_BASELINE_CAP_TOKENS,
    );
    (sql, values)
}
