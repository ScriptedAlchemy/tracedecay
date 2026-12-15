use std::path::{Path, PathBuf};

use super::initialization::{
    RETIRED_ORCHESTRATION_TABLES, SIDECARS, lock_offline_sqlite_family_for_reset,
};
use crate::lifecycle_lease::LifecycleLease;
use crate::storage::reject_symlink_components;
use crate::store_telemetry::store_path_with_suffix;
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};
use tracedecay_domain::configuration::ScopeSourceBinding;
use tracedecay_domain::errors::{ResettableStoreV1, Result, TraceDecayError};
use tracedecay_domain::{DomainError, ProjectId};

mod configuration;

type ProjectBinding = fn(&ProjectId) -> std::result::Result<ScopeSourceBinding, DomainError>;

pub struct RetiredCatalogReset {
    pub removed_tables: usize,
    pub reset_configuration: bool,
}

pub fn reset_retired_orchestration(
    profile: &Path,
    stores: &[(PathBuf, &ResettableStoreV1)],
    lease: &LifecycleLease,
    configuration_schema: &'static str,
    project_binding: ProjectBinding,
) -> Result<Vec<RetiredCatalogReset>> {
    if !lease.is_exclusive() || !lease.guards_profile(profile) {
        return Err(TraceDecayError::Config {
            message: "retired catalog reset requires the exclusive profile lease".to_owned(),
        });
    }

    let mut connections = Vec::new();
    for (path, _) in stores {
        if !path.starts_with(profile) {
            return Err(TraceDecayError::Config {
                message: "retired catalog reset target is outside the profile".to_owned(),
            });
        }
        reject_symlink_components(path, "retired catalog reset")
            .map_err(|error| reset_error(path, error))?;
        let initialization =
            lock_offline_sqlite_family_for_reset(path).map_err(|error| reset_error(path, error))?;
        for suffix in SIDECARS.into_iter().chain([""]) {
            let member = store_path_with_suffix(path, suffix);
            tracedecay_private_fs::framed_log::validate_regular_or_missing(&member)
                .map_err(|error| reset_error(path, error))?;
        }
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|error| reset_error(path, error))?;
        disable_foreign_key_cascades(&connection).map_err(|error| reset_error(path, error))?;
        connections.push((connection, initialization));
    }

    let mut transactions = Vec::new();
    for ((connection, _), (path, target)) in connections.iter_mut().zip(stores) {
        let transaction = connection
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| reset_error(path, error))?;
        let configuration_tables =
            configuration::generated_tables(&transaction, target, path, project_binding)?;
        transactions.push((transaction, path, configuration_tables));
    }

    let mut outcomes = Vec::with_capacity(transactions.len());
    for (transaction, path, tables) in &transactions {
        outcomes.push(stage_reset(
            transaction,
            path,
            tables,
            configuration_schema,
        )?);
    }
    for (transaction, path, _) in transactions {
        transaction
            .commit()
            .map_err(|error| reset_error(path, error))?;
    }
    Ok(outcomes)
}

fn disable_foreign_key_cascades(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute_batch("PRAGMA foreign_keys = OFF")
}

fn drop_table(transaction: &Transaction<'_>, name: &str) -> rusqlite::Result<()> {
    transaction.execute_batch(&format!(
        "DROP TABLE main.\"{}\"",
        name.replace('"', "\"\"")
    ))
}

fn stage_reset(
    transaction: &Transaction<'_>,
    path: &Path,
    configuration_tables: &[String],
    configuration_schema: &str,
) -> Result<RetiredCatalogReset> {
    let sql_error = |error| reset_error(path, error);
    let mut removed_tables = 0;
    for &table in RETIRED_ORCHESTRATION_TABLES {
        let exists: bool = transaction
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
                [table],
                |row| row.get(0),
            )
            .map_err(sql_error)?;
        if exists {
            drop_table(transaction, table).map_err(sql_error)?;
            removed_tables += 1;
        }
    }
    let reset_configuration = !configuration_tables.is_empty();
    if reset_configuration {
        for table in configuration_tables {
            drop_table(transaction, table).map_err(sql_error)?;
        }
        transaction
            .execute_batch(configuration_schema)
            .map_err(sql_error)?;
    }
    if transaction
        .prepare("PRAGMA foreign_key_check")
        .and_then(|mut statement| statement.exists([]))
        .map_err(sql_error)?
    {
        return Err(reset_error(
            path,
            "foreign key check failed. Nothing was wiped.",
        ));
    }
    Ok(RetiredCatalogReset {
        removed_tables,
        reset_configuration,
    })
}

fn reset_error(path: &Path, error: impl std::fmt::Display) -> TraceDecayError {
    TraceDecayError::Database {
        operation: "reset retired catalogs".to_owned(),
        message: format!("{}: {error}", path.display()),
    }
}
