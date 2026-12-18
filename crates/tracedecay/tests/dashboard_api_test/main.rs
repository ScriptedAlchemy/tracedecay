//! Consolidated dashboard API integration tests.
//!
//! All `dashboard_*` integration tests live in this single binary so Windows
//! CI links one test executable instead of twelve. The binary keeps the
//! `dashboard_api_test` name because CI invokes it directly via
//! `cargo nextest run --test dashboard_api_test`.

#![allow(clippy::too_many_lines)]
#[path = "../common/mod.rs"]
mod common;
#[path = "../common/dashboard_package.rs"]
mod dashboard_package;
mod runtime;

mod dashboard_api_support;

mod analytics;
mod api;
mod assets;
mod automation;
mod automation_config;
mod automation_jobs;
mod automation_skills;
mod code_diagnostics;
mod configuration_stall;
mod delivery;
mod doctor;
mod explorer;
mod graph;
mod http_read_retry;
mod loom;
mod memory_curation;
mod projects;
mod savings;
mod settings;
mod storage;
