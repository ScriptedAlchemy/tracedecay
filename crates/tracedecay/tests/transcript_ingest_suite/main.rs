//! Consolidated transcript-ingest integration suite.
//!
//! One test binary for every per-agent transcript ingestion source (Claude,
//! Codex, Cursor, Hermes, Kiro, Cline-like, Vibe) instead of seven separate
//! binaries: each integration test binary links the full `tracedecay` crate
//! separately, and link time dominates Windows CI.

#![allow(clippy::too_many_lines)]
#[path = "../common/mod.rs"]
mod common;

mod support;

mod claude;
mod cline_like;
mod codex;
mod codex_compaction;
mod codex_goals;
mod codex_ingest;
mod codex_response_items;
mod codex_rollout_sources;
mod codex_usage;
mod cursor;
mod cursor_composer;
mod git_correlation;
mod hermes;
mod kimi;
mod kiro;
mod linked_worktree_sessions;
mod opencode;
mod pi;
mod projector_upgrade;
mod provider_contract;
mod restart_atomicity;
mod session_ingest;
mod sessions_for_catch_up;
mod source_identity;
#[cfg(target_os = "linux")]
mod source_polling;
mod vibe;
mod workflow_ingest;
