//! Consolidated code-index integration suite.
//!
//! Every code-index integration test is a module of this one binary so the
//! crate links its dependency closure once; a module that used to be its own
//! `tests/<module>.rs` binary keeps that name as its module prefix.
mod cross_file_import_calls;
mod deterministic_extraction;
mod generations;
mod go_interface_satisfaction;
mod import_evidence;
mod language_registry;
mod production_orchestration;
mod relation_coverage;
mod snapshot_intake;
mod sparse_comment_publication;
mod support;
mod symbol_span_digest;
mod test_attribution;
mod typescript_module_resolution;
