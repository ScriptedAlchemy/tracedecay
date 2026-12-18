//! Consolidated code-index integration suite.
//!
//! Every code-index integration test is a module of this one binary so the
//! crate links its dependency closure once; a module that used to be its own
//! `tests/<module>.rs` binary keeps that name as its module prefix.

mod chunk_incremental;
mod cross_file_import_calls;
mod deterministic_extraction;
mod generations;
mod git_topology_edge_cases;
mod git_topology_projection;
mod go_interface_satisfaction;
mod graph_projection_publication;
mod ignored_source_admissions;
mod import_evidence;
mod language_registry;
mod lineage;
mod production_orchestration;
mod relation_coverage;
mod retained_parse;
mod retained_parse_canonical_identity;
mod sanitized_intake;
mod sealed_generation_restore;
mod search_chunks;
mod sparse_comment_publication;
mod support;
mod symbol_span_digest;
mod test_attribution;
mod typescript_module_resolution;
#[cfg(feature = "live-source")]
mod unmounted_typescript;
