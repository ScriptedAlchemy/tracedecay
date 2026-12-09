//! Consolidated rusqlite-runtime integration suite.
//!
//! Each module was previously a standalone integration-test binary under
//! `tests/<module>.rs`; every one of them linked the same dependency closure.
//! Compiled as modules of one binary, each test keeps its old binary name as
//! its module prefix. The shared `common`, `work_registered_store`, and
//! shared runtime harnesses are compiled once here.

mod common;
// Shared with the root crate's storage_runtime_rusqlite_suite target; mounted once
// here so runtime_reader_restart and runtime_storage do not load the same file twice.
#[path = "../../../../tests/storage_runtime_rusqlite_suite/runtime_test_support.rs"]
mod runtime_test_support;

mod diagnostics_publication;
mod multi_root_scope_set;
mod repository_attachment;
mod runtime_actor;
mod runtime_reader_restart;
mod runtime_storage;
mod storage_contention;
