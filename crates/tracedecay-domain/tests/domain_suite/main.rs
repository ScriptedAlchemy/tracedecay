//! Consolidated domain-contract integration suite.
//!
//! Each module was previously a standalone integration-test binary under
//! `tests/<module>.rs`; every one of them linked the same dependency closure.
//! Compiled as modules of one binary, each test keeps its old binary name as
//! its module prefix.

mod canonical_identity_wire_stability;
mod code_intelligence_types;
mod observation_contract;
mod repository_scope_contract;
mod sanitization_schema_contract;
