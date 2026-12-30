//! TraceDecay language extraction and code-index kernel.
//!
//! This crate owns intake validation, language registry, extraction,
//! chunks, and capability emission port traits, plus the generation engine:
//! immutable generation planning/sealing, increment planning, symbol lineage
//! resolution, projection receipt construction, and the generation-bound
//! test-attribution join. Callers supply captured files and select grammar
//! tiers; this crate never reads a checkout.
//!
//! Contract constructors in this tree validate canonical identities built
//! from controlled formats; the `expect` on those constructor calls documents
//! the canonical-by-construction invariant and can never fail in practice.
#![allow(clippy::expect_used)]

pub mod capabilities;
pub mod chunks;
pub mod extract;
pub mod generations;
pub mod incremental;
pub mod intake;
pub mod languages;
pub mod lineage;
pub mod noncanonical;
mod observe;
pub mod parallelism;
pub mod production;
pub mod projection;
pub mod provider;
pub mod receipts;
pub mod retained_parse;
pub mod test_attribution;

pub use self::intake::CodeIndexIntake;
pub use tracedecay_code_extraction::{
    ImportNamespaceV1, LanguageRegistry as ParserRegistry, name_sites,
};

/// Whether an extracted symbol is the callback of a JavaScript/TypeScript
/// test-framework call (`test("title", …)`, `it(…)`, `describe(…)`). The
/// extractor names such a `function` by its title and records the call's
/// first line as its signature; node:test, vitest, jest, and mocha invoke the
/// callback themselves, so it is live with no caller.
pub fn is_test_framework_callback(record: &lineage::LineageSymbolRecordV1) -> bool {
    record.kind == "function"
        && record
            .signature
            .as_deref()
            .is_some_and(tracedecay_code_extraction::is_test_framework_call_signature)
}

/// Whether an extracted symbol is a parser-attested test annotation.
///
/// Callers combine this marker with the canonical `Annotates` edge instead of
/// inferring runnable tests from names or enclosing modules.
pub fn is_test_marker(record: &lineage::LineageSymbolRecordV1) -> bool {
    record.kind == "annotation_usage" && is_test_annotation_name(&record.simple_name)
}

unsafe extern "C" {
    fn td_test_file(path: *const u8, len: usize) -> bool;
    fn td_test_annotation(name: *const u8, len: usize) -> bool;
}

fn is_test_annotation_name(name: &str) -> bool {
    // SAFETY: the pointer borrows the initialized bytes of `name` for this
    // synchronous call, and the Blood predicate does not retain it.
    unsafe { td_test_annotation(name.as_ptr(), name.len()) }
}

/// Blood matches directory components and filename markers ignoring ASCII
/// case. The pytest filename pattern `test_*.py` is case-sensitive.
///
/// Components that merely contain a marker word (`contest/`, `latest.rs`) do
/// not match, and a marker inside a directory name (`fixtures.test.d/`) is
/// judged by the directory rule, so it does not match either. This is a path
/// heuristic, distinct from parser-proven test annotations; native-path
/// normalization belongs to the admission boundary that produced the path.
pub fn is_test_file(path: &str) -> bool {
    // SAFETY: the pointer borrows the initialized bytes of `path` for this
    // synchronous call, and the Blood predicate does not retain it.
    unsafe { td_test_file(path.as_ptr(), path.len()) }
}

/// Text lent to Blood for one synchronous call.
#[repr(C)]
struct ReportText {
    address: usize,
    length: usize,
}

impl From<&str> for ReportText {
    fn from(text: &str) -> Self {
        Self {
            address: text.as_ptr() as usize,
            length: text.len(),
        }
    }
}

#[cfg(test)]
mod is_test_file_tests {
    use super::{is_test_annotation_name, is_test_file};

    #[test]
    fn qualified_test_attributes_preserve_their_test_marker() {
        for annotation in [
            "test",
            "tokio::test",
            "async_std::test",
            "crate::nested::rstest",
            "wasm_bindgen_test",
            "parameterized",
        ] {
            assert!(is_test_annotation_name(annotation), "{annotation}");
        }
        for annotation in [
            "cfg",
            "tokio::main",
            "test_support",
            "test::",
            "tokio::Test",
            "x:test",
        ] {
            assert!(!is_test_annotation_name(annotation), "{annotation}");
        }
    }

    #[test]
    fn recognized_directory_components_and_filename_markers_match() {
        for path in [
            "tests/my_test.rs",
            "tests/integration.rs",
            "test/foo.rs",
            "spec/models/user_spec.rb",
            "e2e/login.test.ts",
            "src/utils.test.ts",
            "src/utils.spec.js",
            "src/utils_test.rs",
            "src/utils_spec.py",
            "__tests__/component.test.tsx",
            "Tests/MyTest.rs",
            "TESTS/foo.rs",
            "src/Utils.Test.ts",
            "crates/x/tests/",
            "packages/app/src/__tests__/deep/nested/helper.js",
            "src/pkg/test_client.py",
            "src/資料/TeStS/helper.rs",
            "src/test_.py",
        ] {
            assert!(is_test_file(path), "{path}");
        }
    }

    #[test]
    fn marker_words_inside_other_components_do_not_match() {
        for path in [
            "src/lib.rs",
            "src/main.rs",
            "src/utils.rs",
            "src/contest/service.rs",
            "src/latest/mod.rs",
            "src/latest.rs",
            "src/protest.rs",
            "src/spectral/analysis.rs",
            "src/e2e_helpers/setup.rs",
            "src/attests/mod.rs",
            "src/attestation/verify.rs",
            "src/inspector/report.rs",
            "src/test.rs",
            "src/spec.rb",
            "src/fixtures.test.d/data.rs",
            "src/testnet/client.rs",
            "src/test_support.rs",
            "src/pkg/contest_client.py",
            "src/TEST_client.py",
            "src/test_client.PY",
            "tests",
            "",
        ] {
            assert!(!is_test_file(path), "{path}");
        }
    }
}
