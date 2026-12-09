//! Consolidated application-layer integration suite.
//!
//! Each module was previously a standalone integration-test binary under
//! `tests/<module>.rs`; every one of them linked the same dependency closure.
//! Compiled as modules of one binary, each test keeps its old binary name as
//! its module prefix.

mod delivery_settlement_observability;
mod github_stack_anchor_authority;
mod github_stack_coordinator;
mod github_stack_drift_observability;
mod native_declared_topology_projection;
mod observability_producer_shutdown;
mod observability_runtime_contract;
mod registered_scope_route;
