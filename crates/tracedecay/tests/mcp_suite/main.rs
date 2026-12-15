//! Consolidated MCP integration test suite.
//!
//! Windows CI links every integration-test binary separately, and link time
//! dominates the test job. Folding the MCP suites into one binary removes
//! five extra link steps while keeping each former file as its own module,
//! so nextest test names stay prefixed with the original suite name (e.g.
//! `mcp_handler_test::…`) and `.config/nextest.toml` can keep the original
//! Windows test-group assignments per module.

#![allow(clippy::too_many_lines)]
// Handler fixtures thread one request's full argument set through a single
// builder call; splitting them would hide which inputs a case actually binds.
#![allow(clippy::too_many_arguments)]
// Deeply nested async fixture bodies exceed rustc's default layout query
// depth under the perf profile; match the workspace-standard limit used by
// the tracedecay lib and CLI crate roots.
#![recursion_limit = "256"]

#[path = "../common/mod.rs"]
mod common;
#[path = "../common/dashboard_package.rs"]
mod dashboard_package;

mod analytics_test;
#[cfg(feature = "test-transport")]
mod changelog_behavior_test;
mod context_lexical_anchor_eval_test;
mod context_related_order_test;
mod context_relevance_eval_test;
mod diagnostics_read_test;
mod fixture;
mod git_correlation_test;
mod health_read_behavior;
#[cfg(feature = "test-transport")]
mod insert_at_symbol_behavior_test;
mod mcp_cli_serve_test;
mod mcp_dashboard_tool_test;
mod mcp_handler_test;
mod mcp_rendering_test;
#[cfg(feature = "test-transport")]
mod mcp_server_test;
mod multi_mcp_coordination_test;
#[cfg(unix)]
mod native_root_daemon_test;
mod serve_harness;
#[cfg(unix)]
mod serve_protocol_revision_test;
#[cfg(unix)]
mod serve_repeat_read_test;
mod serve_template_path_test;
#[cfg(unix)]
mod serve_tool_surface_test;
mod status_behavior_test;
mod support;
mod workflow_query_test;
