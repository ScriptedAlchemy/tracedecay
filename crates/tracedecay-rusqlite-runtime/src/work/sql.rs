//! Shared registered exact-SQL plumbing for every Work table.

use std::time::Duration;

use super::*;

pub(crate) use crate::exact_sql::{
    integer_column as exact_sql_integer, text_column as exact_sql_text,
};

/// A nonterminal attempt is actionable only until a committed retry receipt
/// replaces its capacity and recovery authority with the named new attempt.
/// Queries using this predicate must alias `work_attempts_v1` as `attempt`.
pub(crate) const ACTIVE_ATTEMPT_PREDICATE: &str = "attempt.terminal = 0
    AND NOT EXISTS (
        SELECT 1 FROM work_retry_receipts_v1 AS retry
        WHERE retry.project_id = attempt.project_id
          AND retry.repository_id = attempt.repository_id
          AND retry.worktree_id = attempt.worktree_id
          AND retry.actor_id = attempt.actor_id
          AND retry.policy_digest = attempt.policy_digest
          AND retry.task_id = attempt.task_id
          AND retry.run_id = attempt.run_id
          AND retry.original_attempt_id = attempt.attempt_id
    )";

pub(crate) fn authority_params(authority: &WorkAuthority) -> [&str; 5] {
    [
        authority.project_id().as_str(),
        authority.repository_id().as_str(),
        authority.worktree_id().as_str(),
        authority.actor_id().as_str(),
        authority.policy_digest().as_str(),
    ]
}
pub(crate) fn authority_params_owned(authority: &WorkAuthority) -> Vec<ExactSqlValue> {
    authority_params(authority)
        .into_iter()
        .map(|value| ExactSqlValue::Text(value.to_owned()))
        .collect()
}

pub(crate) fn exact_sql_statement(
    sql: &str,
    params: Vec<ExactSqlValue>,
) -> Result<ExactSqlStatement, crate::exact_sql::ExactSqlError> {
    ExactSqlStatement::new(sql.to_owned(), params)
}

pub(crate) trait RegisteredWorkQuery {
    fn work_query(
        &self,
        statement: ExactSqlStatement,
    ) -> Result<ExactSqlRows, crate::exact_sql::ExactSqlError>;
}

impl RegisteredWorkQuery for ExactSqlHandle {
    fn work_query(
        &self,
        statement: ExactSqlStatement,
    ) -> Result<ExactSqlRows, crate::exact_sql::ExactSqlError> {
        self.query(statement, Duration::from_secs(5))
    }
}

impl RegisteredWorkQuery for ExactSqlTransaction {
    fn work_query(
        &self,
        statement: ExactSqlStatement,
    ) -> Result<ExactSqlRows, crate::exact_sql::ExactSqlError> {
        self.query(statement)
    }
}

impl RegisteredWorkQuery for crate::exact_sql::ExactSqlReadSnapshot {
    fn work_query(
        &self,
        statement: ExactSqlStatement,
    ) -> Result<ExactSqlRows, crate::exact_sql::ExactSqlError> {
        self.query(statement)
    }
}

impl RegisteredWorkQuery for crate::exact_sql::ExactSqlJobTransaction<'_> {
    fn work_query(
        &self,
        statement: ExactSqlStatement,
    ) -> Result<ExactSqlRows, crate::exact_sql::ExactSqlError> {
        self.query(statement)
    }
}

/// A write transaction a Work storage body runs its statements in: an
/// interactive transaction or a writer job.
pub(crate) trait RegisteredWorkWrite: RegisteredWorkQuery {
    fn work_execute(
        &self,
        statement: ExactSqlStatement,
    ) -> Result<crate::exact_sql::ExactSqlExecuteResult, crate::exact_sql::ExactSqlError>;
}

impl RegisteredWorkWrite for ExactSqlTransaction {
    fn work_execute(
        &self,
        statement: ExactSqlStatement,
    ) -> Result<crate::exact_sql::ExactSqlExecuteResult, crate::exact_sql::ExactSqlError> {
        self.execute(statement)
    }
}

impl RegisteredWorkWrite for crate::exact_sql::ExactSqlJobTransaction<'_> {
    fn work_execute(
        &self,
        statement: ExactSqlStatement,
    ) -> Result<crate::exact_sql::ExactSqlExecuteResult, crate::exact_sql::ExactSqlError> {
        self.execute(statement)
    }
}

pub(crate) fn registered_work_query(
    source: &impl RegisteredWorkQuery,
    sql: &str,
    params: Vec<ExactSqlValue>,
) -> Result<ExactSqlRows, crate::exact_sql::ExactSqlError> {
    source.work_query(exact_sql_statement(sql, params)?)
}
