//! Canonical persistence for daemon-owned Git index transactions.
//!
//! This module owns the `SQLite` adapter for Git index transaction state.

mod schema;
mod store;

pub use schema::ensure_git_index_transaction_schema;
pub use store::{GitIndexPreviewInputGcResult, GlobalDbGitIndexTransactionStore};

#[cfg(test)]
mod tests;
