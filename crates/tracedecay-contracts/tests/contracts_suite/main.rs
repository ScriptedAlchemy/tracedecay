//! Consolidated contract-crate integration suite.
//!
//! Each module was previously a standalone integration-test binary under
//! `tests/<module>.rs`; every one of them linked the same dependency closure.
//! Compiled as modules of one binary, each test keeps its old binary name as
//! its module prefix. `common` is compiled once here and reached through
//! `use crate::common;` from the modules that used to declare it.

mod common;

mod advisory_requests;
mod callable_code_queries;
mod catalog_contributions;
mod diagnostic_provider_identity;
mod doctor_advisory_feedback;
mod doctor_report;
mod effect_receipts;
mod evidence_contract;
mod feedback_advisory_cycle;
mod feedback_cycle;
mod git_read_contract;
mod git_sdk_catalog;
mod github_stack_signal_expand_catalog;
mod memory_use_cases;
mod multi_root_catalog;
mod multi_root_query;
mod multi_root_scope_set;
mod observability_share_contract;
mod policy_composition;
mod primitive_sdk_catalog;
mod source_edit_effect;
mod source_edit_sdk_catalog;
mod stream_contract;
mod surface_binding_parity;
