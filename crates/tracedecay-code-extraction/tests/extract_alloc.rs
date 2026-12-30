//! Hot-path extraction allocation budgets and signature identity.
//!
//! The Rust, TypeScript/JavaScript, and Python extract walks must not copy
//! the whole file into `ExtractionState` or own a full-item `String` just to
//! keep a small signature prefix. Each fixture here pairs a tiny item header
//! with a huge body (hundreds of KB of repeated statements), proves the
//! emitted signature strings byte-for-byte, and caps the bytes allocated
//! during the walk below the fixture size. A whole-file or whole-item copy
//! busts the budget immediately.
//!
//! This suite is its own test binary (not a `main.rs` module) because the
//! byte budget needs a counting `#[global_allocator]`, which is
//! binary-global.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::fmt::Write as _;

use sha2::{Digest, Sha256};
use tracedecay_code_extraction::ExtractionArtifactV1;
use tracedecay_code_extraction::{
    BashExtractor, BatchExtractor, CExtractor, CSharpExtractor, ClojureExtractor, CobolExtractor,
    CppExtractor, DartExtractor, DockerfileExtractor, ElixirExtractor, ErlangExtractor,
    FSharpExtractor, FortranExtractor, GlslExtractor, GoExtractor, GwBasicExtractor,
    HaskellExtractor, HlslExtractor, JavaExtractor, JuliaExtractor, KotlinExtractor,
    LanguageExtractor, LeanExtractor, LuaExtractor, MarkdownExtractor, MsBasic2Extractor,
    NixExtractor, ObjcExtractor, OcamlExtractor, PascalExtractor, PerlExtractor, PhpExtractor,
    PowerShellExtractor, ProtoExtractor, PythonExtractor, QBasicExtractor, QuintExtractor,
    RExtractor, RubyExtractor, RustExtractor, ScalaExtractor, SqlExtractor, SwiftExtractor,
    TomlExtractor, TypeScriptExtractor, VbNetExtractor, WgslExtractor, ZigExtractor, ts_provider,
};
use tracedecay_domain::{EdgeKind, ExtractionResult, NodeKind};
use tree_sitter::{Parser, Tree};

/// Counts bytes handed out by the Rust allocator on the current thread.
/// Thread-local so parallel tests in this binary do not cross-count.
struct CountingAllocator;

thread_local! {
    static ALLOCATED_BYTES: Cell<usize> = const { Cell::new(0) };
}

unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATED_BYTES.with(|counter| counter.set(counter.get() + layout.size()));
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        ALLOCATED_BYTES.with(|counter| counter.set(counter.get() + layout.size()));
        unsafe { System.alloc_zeroed(layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let grown = new_size.saturating_sub(layout.size());
        ALLOCATED_BYTES.with(|counter| counter.set(counter.get() + grown));
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

#[global_allocator]
static GLOBAL_ALLOCATOR: CountingAllocator = CountingAllocator;

/// Run `work` and return its value plus the bytes allocated while it ran.
fn measure_allocation<T>(work: impl FnOnce() -> T) -> (T, usize) {
    let before = ALLOCATED_BYTES.with(Cell::get);
    let value = work();
    let after = ALLOCATED_BYTES.with(Cell::get);
    (value, after - before)
}

/// Statement lines per hot body. Each line carries `PAD_WIDTH` bytes of
/// trailing comment so the body is huge in *bytes* while staying small in
/// node count. The memcpy waste under test scales with bytes, while the
/// legitimate walk cost (complexity traversal stack) scales with nodes.
const BODY_LINES: usize = 640;
const PAD_WIDTH: usize = 960;

/// Bytes in the single-line string-literal bodies below. Those items (a
/// TypeScript expression-bodied arrow, a Python one-line suite) contain no
/// `{` and no `=>` after the header, so the signature helpers must cut at
/// the body child; a helper that copies the whole item instead busts the
/// allocation budget and changes the pinned signature.
const INLINE_LITERAL_WIDTH: usize = 200_000;
const REGIONAL_SOURCE_BYTES: usize = 1_500_000;
const REGIONAL_BASE_BUDGET: usize = 64 * 1024;

fn push_inline_literal(source: &mut String) {
    for _ in 0..INLINE_LITERAL_WIDTH {
        source.push('x');
    }
}

fn push_padded_statement(source: &mut String, statement: &str, comment_marker: &str) {
    source.push_str(statement);
    source.push(' ');
    source.push_str(comment_marker);
    source.push(' ');
    for _ in 0..PAD_WIDTH {
        source.push('x');
    }
    source.push('\n');
}

fn regional_fixture(trailing_item: &str) -> String {
    regional_fixture_padded(" ", trailing_item)
}

/// Like [`regional_fixture`] but each padding line starts with `line_prefix`
/// (a line-comment marker for grammars whose scanner is super-linear over a
/// megabyte of bare blank space).
fn regional_fixture_padded(line_prefix: &str, trailing_item: &str) -> String {
    let padding_line = format!(
        "{line_prefix}{}\n",
        " ".repeat(PAD_WIDTH - line_prefix.len())
    );
    let mut source = String::with_capacity(REGIONAL_SOURCE_BYTES + trailing_item.len());
    while source.len() + padding_line.len() + trailing_item.len() <= REGIONAL_SOURCE_BYTES {
        source.push_str(&padding_line);
    }
    source.push_str(trailing_item);
    source
}

fn rust_fixture() -> String {
    let mut source = String::with_capacity(BODY_LINES * (PAD_WIDTH + 32) + 512);
    source.push_str("/// Hot fixture: tiny header, huge body.\n");
    source.push_str("pub fn hot_path(seed: u64) -> u64 {\n");
    source.push_str("    let mut acc = seed;\n");
    for _ in 0..BODY_LINES {
        push_padded_statement(&mut source, "    acc ^= 251;", "//");
    }
    source.push_str("    acc\n}\n\n");
    source.push_str("/// Marker struct after the hot function.\n");
    source.push_str("pub struct Marker;\n");
    source
}

fn typescript_fixture() -> String {
    let mut source = String::with_capacity(BODY_LINES * 2 * (PAD_WIDTH + 32) + 512);
    source.push_str("/** Hot fixture: tiny header, huge body. */\n");
    source.push_str("export function hotPath(seed: number): number {\n");
    source.push_str("  let acc = seed;\n");
    for _ in 0..BODY_LINES {
        push_padded_statement(&mut source, "  acc = (acc ^ 251) >>> 0;", "//");
    }
    source.push_str("  return acc;\n}\n\n");
    source.push_str("/** Arrow companion with the same huge body. */\n");
    source.push_str("export const hotArrow = (seed: number): number => {\n");
    source.push_str("  let acc = seed;\n");
    for _ in 0..BODY_LINES {
        push_padded_statement(&mut source, "  acc = (acc ^ 251) >>> 0;", "//");
    }
    source.push_str("  return acc;\n};\n\n");
    source.push_str("export const hotExpr = (seed: number): string => \"");
    push_inline_literal(&mut source);
    source.push_str("\";\n\n");
    source.push_str("export type MarkerAlias = number;\n");
    source
}

fn python_fixture() -> String {
    let mut source = String::with_capacity(BODY_LINES * (PAD_WIDTH + 32) + 512);
    source.push_str("def hot_path(seed):\n");
    source.push_str("    \"\"\"Hot fixture: tiny header, huge body.\"\"\"\n");
    source.push_str("    acc = seed\n");
    for _ in 0..BODY_LINES {
        push_padded_statement(&mut source, "    acc = (acc ^ 251) & 1023", "#");
    }
    source.push_str("    return acc\n\n\n");
    source.push_str("def hot_inline(seed): return \"");
    push_inline_literal(&mut source);
    source.push_str("\"\n\n\n");
    source.push_str("class Marker:\n");
    source.push_str("    \"\"\"Marker class after the hot function.\"\"\"\n\n");
    source.push_str("    def tiny(self):\n");
    source.push_str("        return 1\n");
    source
}

/// Tree walk over a plain grammar: the parse text is the source.
fn extract_parsed(
    extractor: &dyn LanguageExtractor,
    file_path: &str,
    source: &str,
    tree: &Tree,
) -> ExtractionArtifactV1 {
    extractor.extract_parsed_artifact_prepared(file_path, source, source, tree)
}

fn parse_with_grammar(key: &str, source: &str) -> Tree {
    let mut parser = Parser::new();
    parser
        .set_language(&ts_provider::try_language(key).expect("bundled grammar"))
        .expect("configure parser");
    parser.parse(source, None).expect("parse fixture")
}

/// (name, signature) rows for every non-File node, sorted for comparison.
fn signature_rows(result: &ExtractionResult) -> Vec<(String, Option<String>)> {
    let mut rows: Vec<(String, Option<String>)> = result
        .nodes
        .iter()
        .filter(|node| node.kind != NodeKind::File)
        .map(|node| (node.name.clone(), node.signature.clone()))
        .collect();
    rows.sort();
    rows
}

/// The pins come from the previous extractor's serialized rows with only the
/// retired node metadata removed. Keep row order and every retained field exact.
/// Exclude elapsed time on both sides.
fn canonical_digest(result: &ExtractionResult) -> String {
    let mut stable = result.clone();
    stable.duration_ms = 0;
    let encoded = serde_json::to_vec(&stable).expect("serialize canonical extraction rows");
    Sha256::digest(encoded)
        .iter()
        .fold(String::with_capacity(64), |mut digest, byte| {
            write!(&mut digest, "{byte:02x}").expect("write digest");
            digest
        })
}

fn signature_of<'r>(result: &'r ExtractionResult, kind: NodeKind, name: &str) -> &'r str {
    result
        .nodes
        .iter()
        .find(|node| node.kind == kind && node.name == name)
        .unwrap_or_else(|| panic!("missing {name}"))
        .signature
        .as_deref()
        .unwrap_or_else(|| panic!("{name} has no signature"))
}

fn call_bindings(result: &ExtractionResult) -> Vec<(&str, &str)> {
    result
        .unresolved_refs
        .iter()
        .filter(|reference| reference.reference_kind == EdgeKind::Calls)
        .filter_map(|reference| {
            let owner = result
                .nodes
                .iter()
                .find(|node| node.id == reference.from_node_id)?;
            Some((owner.name.as_str(), reference.reference_name.as_str()))
        })
        .collect()
}

/// Drive `extract` and `extract_parsed` (full document) on the same source,
/// assert both walks agree on every signature string, and return the parsed
/// walk plus the bytes it allocated.
fn extract_both_and_compare(
    extractor: &dyn LanguageExtractor,
    file_path: &str,
    source: &str,
    grammar_key: &str,
) -> (ExtractionArtifactV1, usize) {
    let full = extractor.extract_artifact(file_path, source).result;
    assert!(full.errors.is_empty(), "extract errors: {:?}", full.errors);

    let tree = parse_with_grammar(grammar_key, source);
    let (parsed, walk_bytes) =
        measure_allocation(|| extract_parsed(extractor, file_path, source, &tree));
    assert!(
        parsed.result.errors.is_empty(),
        "extract_parsed errors: {:?}",
        parsed.result.errors
    );
    assert_eq!(
        signature_rows(&full),
        signature_rows(&parsed.result),
        "extract and extract_parsed must emit identical signature strings"
    );
    (parsed, walk_bytes)
}

#[test]
fn rust_hot_walk_owns_only_signature_prefixes() {
    let source = rust_fixture();
    let (parsed, walk_bytes) = extract_both_and_compare(&RustExtractor, "hot.rs", &source, "rust");

    assert_eq!(
        signature_of(&parsed.result, NodeKind::Function, "hot_path"),
        "pub fn hot_path(seed: u64) -> u64"
    );
    assert_eq!(
        signature_of(&parsed.result, NodeKind::Struct, "Marker"),
        "pub struct Marker;"
    );
    let hot = parsed
        .result
        .nodes
        .iter()
        .find(|node| node.name == "hot_path")
        .expect("hot_path node");
    assert!(!hot.is_async);

    assert!(
        walk_bytes < source.len(),
        "rust walk allocated {walk_bytes} bytes for a {} byte source; \
         it must not copy the file or whole items",
        source.len()
    );
}

#[test]
fn typescript_hot_walk_owns_only_signature_prefixes() {
    let source = typescript_fixture();
    let (parsed, walk_bytes) =
        extract_both_and_compare(&TypeScriptExtractor, "hot.ts", &source, "typescript");

    assert_eq!(
        signature_of(&parsed.result, NodeKind::Function, "hotPath"),
        "function hotPath(seed: number): number"
    );
    assert_eq!(
        signature_of(&parsed.result, NodeKind::ArrowFunction, "hotArrow"),
        "hotArrow = (seed: number): number =>"
    );
    assert_eq!(
        signature_of(&parsed.result, NodeKind::ArrowFunction, "hotExpr"),
        "hotExpr = (seed: number): string =>"
    );
    assert_eq!(
        signature_of(&parsed.result, NodeKind::TypeAlias, "MarkerAlias"),
        "type MarkerAlias = number;"
    );
    assert!(
        walk_bytes < source.len(),
        "typescript walk allocated {walk_bytes} bytes for a {} byte source; \
         it must not copy the file or whole items",
        source.len()
    );
}

#[test]
fn python_hot_walk_owns_only_signature_prefixes() {
    let source = python_fixture();
    let (parsed, walk_bytes) =
        extract_both_and_compare(&PythonExtractor, "hot.py", &source, "python");

    assert_eq!(
        signature_of(&parsed.result, NodeKind::Function, "hot_path"),
        "def hot_path(seed)"
    );
    assert_eq!(
        signature_of(&parsed.result, NodeKind::Function, "hot_inline"),
        "def hot_inline(seed)"
    );
    assert_eq!(
        signature_of(&parsed.result, NodeKind::Class, "Marker"),
        "class Marker"
    );
    assert_eq!(
        signature_of(&parsed.result, NodeKind::Method, "tiny"),
        "def tiny(self)"
    );
    assert!(
        walk_bytes < source.len(),
        "python walk allocated {walk_bytes} bytes for a {} byte source; \
         it must not copy the file or whole items",
        source.len()
    );
}

#[test]
fn bash_script_walk_borrows_source_and_binds_top_level_calls() {
    let source = regional_fixture("kept() { echo kept; }\nkept\ntiny() { echo tiny; }\n");
    let cold = BashExtractor.extract_artifact("region.sh", &source).result;
    let tree = parse_with_grammar("bash", &source);
    let (parsed, walk_bytes) =
        measure_allocation(|| extract_parsed(&BashExtractor, "region.sh", &source, &tree));
    assert!(
        walk_bytes < source.len(),
        "Bash walk allocated {walk_bytes} bytes for a {} byte source",
        source.len()
    );
    assert!(
        parsed
            .result
            .nodes
            .iter()
            .any(|node| node.kind == NodeKind::Function && node.name == "kept"),
        "the script walk must include kept"
    );
    let mut calls = call_bindings(&parsed.result);
    calls.sort_unstable();
    assert_eq!(
        calls,
        [("kept", "echo"), ("region", "kept"), ("tiny", "echo")]
    );
    assert_eq!(canonical_digest(&cold), canonical_digest(&parsed.result));
    assert_eq!(
        canonical_digest(&cold),
        "8a54dccfdcf177759e96988427767220e613aa3e4ec94f28c1560c3457ed3b37"
    );
}

/// Each fixture checks the borrowed walk against an independent reference digest.
struct MigratedLanguageCase {
    extractor: &'static dyn LanguageExtractor,
    file_path: &'static str,
    grammar_key: &'static str,
    /// Prefix for every padding line; `" "` is bare blank space.
    line_prefix: &'static str,
    trailing_item: &'static str,
    expected_digest: &'static str,
}

const MIGRATED_LANGUAGE_CASES: &[MigratedLanguageCase] = &[
    MigratedLanguageCase {
        extractor: &GoExtractor,
        file_path: "region.go",
        grammar_key: "go",
        line_prefix: " ",
        trailing_item: "func tiny() int { return 1 }\n",
        expected_digest: "bc609b910ba0cde6a37b21ae9a06bf24dc27ad34b0ba9353ac9f9a2173507e36",
    },
    MigratedLanguageCase {
        extractor: &HaskellExtractor,
        file_path: "Region.hs",
        grammar_key: "haskell",
        line_prefix: " ",
        trailing_item: "tiny = 1\n",
        expected_digest: "c6e1955425fdf61297bcaf3140644dc89caeee766ea00fd877ebb4f42b90a063",
    },
    MigratedLanguageCase {
        extractor: &SqlExtractor,
        file_path: "region.sql",
        grammar_key: "sql",
        line_prefix: " ",
        trailing_item: "CREATE TABLE tiny (id INT);\n",
        expected_digest: "a6ac004b1c27269502134a8a0e2d83d1944f9d035a4a8eb2bd71421d04d00951",
    },
    MigratedLanguageCase {
        extractor: &TomlExtractor,
        file_path: "region.toml",
        grammar_key: "toml",
        line_prefix: " ",
        trailing_item: "tiny = 1\n",
        expected_digest: "0622673ed073cf7e28b6180148fc2d8a31f1d1077940f28bafd78b198c5fa941",
    },
    MigratedLanguageCase {
        extractor: &RExtractor,
        file_path: "region.r",
        grammar_key: "r",
        line_prefix: " ",
        trailing_item: "tiny <- function() 1\n",
        expected_digest: "b51cb6b91d1404926ef26710c9d700d2ea9634dd34f052647c1ba1c63f90f302",
    },
    MigratedLanguageCase {
        extractor: &LeanExtractor,
        file_path: "region.lean",
        grammar_key: "lean",
        line_prefix: " ",
        trailing_item: "def tiny : Nat := 1\n",
        expected_digest: "b2a621872cc7d397f1b629473b337cfd0cd0880fea8ecef78ea1c32ef8b40aa1",
    },
    MigratedLanguageCase {
        extractor: &QuintExtractor,
        file_path: "region.qnt",
        grammar_key: "quint",
        line_prefix: " ",
        trailing_item: "module Tiny {}\n",
        expected_digest: "34d70122267a8a59ce8229c69a3051c33c01a96019de3c1d7e9abd823ec4c559",
    },
    MigratedLanguageCase {
        extractor: &ErlangExtractor,
        file_path: "region.erl",
        grammar_key: "erlang",
        line_prefix: " ",
        trailing_item: "tiny() -> ok.\n",
        expected_digest: "31981b209b48b97de8f135a0e6c4cf6d5ad55e8453b77f8432875af3db5d4f61",
    },
    MigratedLanguageCase {
        extractor: &JuliaExtractor,
        file_path: "region.jl",
        grammar_key: "julia",
        line_prefix: " ",
        trailing_item: "function tiny(); return 1; end\n",
        expected_digest: "5e83e8bd83f98327238078c80c2bdade2c63765bbc26e268233e1c324f3da9a7",
    },
    MigratedLanguageCase {
        extractor: &BatchExtractor,
        file_path: "region.bat",
        grammar_key: "batch",
        line_prefix: " ",
        trailing_item: ":tiny\n",
        expected_digest: "5e4d42e331f3ae0b2b9bc58c96efd146bb2c387ac0d342fa68a943bdcc111555",
    },
    MigratedLanguageCase {
        extractor: &PowerShellExtractor,
        file_path: "region.ps1",
        grammar_key: "powershell",
        line_prefix: " ",
        trailing_item: "function tiny { return 1 }\n",
        expected_digest: "79086039af921f7368a727607cf5311099fd6dc8e0a41d4d9a32d7f6e4d58433",
    },
    MigratedLanguageCase {
        extractor: &ClojureExtractor,
        file_path: "region.clj",
        grammar_key: "clojure",
        line_prefix: " ",
        trailing_item: "(defn tiny [] 1)\n",
        expected_digest: "01ca5f4563307cfe02e05b7eacacc9dead3b8ae6aded5363e4f409b010f2d652",
    },
    MigratedLanguageCase {
        extractor: &MsBasic2Extractor,
        file_path: "region.bas",
        grammar_key: "msbasic2",
        line_prefix: " ",
        trailing_item: "10 LET TINY = 1\n",
        expected_digest: "8668963fe963e88223ceca25ec1d088a8dc9e6d4c42cdc401437fa3737545ed5",
    },
    MigratedLanguageCase {
        extractor: &WgslExtractor,
        file_path: "region.wgsl",
        grammar_key: "wgsl",
        line_prefix: "//",
        trailing_item: "fn tiny() -> i32 { return 1; }\n",
        expected_digest: "b6c2e607166671674e7c329051876c6cbb989934ee415388559ffb6541bfb8e7",
    },
    MigratedLanguageCase {
        extractor: &LuaExtractor,
        file_path: "region.lua",
        grammar_key: "lua",
        line_prefix: " ",
        trailing_item: "function tiny() return 1 end\n",
        expected_digest: "2ecdb0af52e0ab55d97bbd690dbdc211f91f2198cf894b93502d46df71080d73",
    },
    MigratedLanguageCase {
        extractor: &FSharpExtractor,
        file_path: "region.fs",
        grammar_key: "fsharp",
        line_prefix: " ",
        trailing_item: "let tiny () = 1\n",
        expected_digest: "dbbf51d2eb889f0e9181757088403997476638fb0b0b1db96ec4841c474b6e72",
    },
    MigratedLanguageCase {
        extractor: &OcamlExtractor,
        file_path: "region.ml",
        grammar_key: "ocaml",
        line_prefix: " ",
        trailing_item: "let tiny () = 1\n",
        expected_digest: "5a424f5516879c0776a31914845c779de97f64eb5625358cc3562307ce9721d9",
    },
    MigratedLanguageCase {
        extractor: &ElixirExtractor,
        file_path: "region.ex",
        grammar_key: "elixir",
        line_prefix: " ",
        trailing_item: "defmodule Tiny do end\n",
        expected_digest: "3109459aa0d15120f2a3d38820d368aefecd898ca33758fcc0445933f7b61611",
    },
    MigratedLanguageCase {
        extractor: &HlslExtractor,
        file_path: "region.hlsl",
        grammar_key: "hlsl",
        line_prefix: " ",
        trailing_item: "float tiny() { return 1.0; }\n",
        expected_digest: "36c965e81ab42ca45d0cf3b814a86f35a667dfcd37f04dd1348078c3be0564f2",
    },
    MigratedLanguageCase {
        extractor: &GwBasicExtractor,
        file_path: "region.gw",
        grammar_key: "gwbasic",
        line_prefix: " ",
        trailing_item: "10 DEF FNTINY(X)=X\n",
        expected_digest: "f2a6a9642078d0fc20ca4b37976492cf53381128d7aab67ec42f417c403e1424",
    },
    MigratedLanguageCase {
        extractor: &DockerfileExtractor,
        file_path: "region.dockerfile",
        grammar_key: "dockerfile",
        line_prefix: " ",
        trailing_item: "FROM scratch AS tiny\n",
        expected_digest: "3bbc25e2ddcaf860528a0738a29cb5b5bc73a1512b437cf6d28fe1c619a15e13",
    },
    MigratedLanguageCase {
        extractor: &CobolExtractor,
        file_path: "region.cob",
        grammar_key: "cobol",
        line_prefix: " ",
        trailing_item: "IDENTIFICATION DIVISION. PROGRAM-ID. TINY.\n",
        expected_digest: "a361e869185dac838c0b317b5f66a2851ebbd8599abb54979e8d8575d4ff6a17",
    },
    MigratedLanguageCase {
        extractor: &CppExtractor,
        file_path: "region.cpp",
        grammar_key: "cpp",
        line_prefix: " ",
        trailing_item: "int tiny() { return 1; }\n",
        expected_digest: "a2ebe52003154a9255320875c7e1e7a073791789a5e3f33b6522d61f8ad01f89",
    },
    MigratedLanguageCase {
        extractor: &QBasicExtractor,
        file_path: "region.qb",
        grammar_key: "qbasic",
        line_prefix: " ",
        trailing_item: "CONST TINY = 1\n",
        expected_digest: "121667005e917846f24eb2b923c98db1d26d1a28c0e8fe97e0a02e6376d50df2",
    },
    MigratedLanguageCase {
        extractor: &GlslExtractor,
        file_path: "region.glsl",
        grammar_key: "glsl",
        line_prefix: " ",
        trailing_item: "float tiny() { return 1.0; }\n",
        expected_digest: "1d0597c9b43dbc6713413b1806a05b2dc347f7d81e27ca8a2908f61155643e01",
    },
    MigratedLanguageCase {
        extractor: &RubyExtractor,
        file_path: "region.rb",
        grammar_key: "ruby",
        line_prefix: " ",
        trailing_item: "def tiny; 1; end\n",
        expected_digest: "5e9a180f85c588cec27391e9c5dcfb60cb5220c35fccca41d6bd5117c85e6dd2",
    },
    MigratedLanguageCase {
        extractor: &PerlExtractor,
        file_path: "region.pl",
        grammar_key: "perl",
        line_prefix: " ",
        trailing_item: "sub tiny { return 1; }\n",
        expected_digest: "e11cc67396c751b6c0dd278c68d87028d26a5aafdd76c84d3d1399a040ece40e",
    },
    MigratedLanguageCase {
        extractor: &ProtoExtractor,
        file_path: "region.proto",
        grammar_key: "protobuf",
        line_prefix: "//",
        trailing_item: "syntax = \"proto3\";\nmessage Tiny { int32 value = 1; }\n",
        expected_digest: "4ad26628519c1deb474d8ed6102489b318c966700bd0d5e79c570f1ba71077f4",
    },
    MigratedLanguageCase {
        extractor: &MarkdownExtractor,
        file_path: "region.md",
        grammar_key: "markdown",
        line_prefix: " ",
        trailing_item: "# Tiny\n",
        expected_digest: "4e6121b937c7a32bf703ac5a3fe128cb9780f932111a975469fe5ccfbcd8cf3e",
    },
    MigratedLanguageCase {
        extractor: &ZigExtractor,
        file_path: "region.zig",
        grammar_key: "zig",
        line_prefix: " ",
        trailing_item: "pub fn tiny() void {}\n",
        expected_digest: "2b7fa9f7004f824448f83e92cf85725fc1d8922ccadae9771c6436df287d3cdb",
    },
    MigratedLanguageCase {
        extractor: &FortranExtractor,
        file_path: "region.f90",
        grammar_key: "fortran",
        line_prefix: " ",
        trailing_item: "program tiny; end program tiny\n",
        expected_digest: "9913ab8410e2290d7932c46290e9ab21a71c609b6007f5377d079c17e491c6f5",
    },
    MigratedLanguageCase {
        extractor: &NixExtractor,
        file_path: "region.nix",
        grammar_key: "nix",
        line_prefix: " ",
        trailing_item: "{ tiny = x: x; }\n",
        expected_digest: "5631136d43acbb21adf48747f023573ec0070bec775f2066d65ca7c5c072fac3",
    },
    MigratedLanguageCase {
        extractor: &PhpExtractor,
        file_path: "region.php",
        grammar_key: "php",
        line_prefix: " ",
        trailing_item: "<?php function tiny() {}\n",
        expected_digest: "4fec1376e640d2cbfc90972221643ceed074481f239568f44973ad82530b28be",
    },
    MigratedLanguageCase {
        extractor: &ObjcExtractor,
        file_path: "region.m",
        grammar_key: "objc",
        line_prefix: " ",
        trailing_item: "int tiny(void) { return 1; }\n",
        expected_digest: "55c51ff2c42c98f129376342ced4fc6c8ca27bed807cea9a1f478b17c438cb19",
    },
    MigratedLanguageCase {
        extractor: &PascalExtractor,
        file_path: "region.pas",
        grammar_key: "pascal",
        line_prefix: " ",
        trailing_item: "program Tiny; begin end.\n",
        expected_digest: "3a7826c326bf95b459bbff41fff91d224bc638e6fc2a081d0843dd4d3a293832",
    },
    MigratedLanguageCase {
        extractor: &SwiftExtractor,
        file_path: "region.swift",
        grammar_key: "swift",
        line_prefix: " ",
        trailing_item: "func tiny() {}\n",
        expected_digest: "60a73a98302c82a9f47d8932e181ee10fe7ff2b6ce9a8a07f190ab499b707711",
    },
    MigratedLanguageCase {
        extractor: &JavaExtractor,
        file_path: "region.java",
        grammar_key: "java",
        line_prefix: " ",
        trailing_item: "public class Tiny {}\n",
        expected_digest: "8322b536ff78ca1abfd004127af1ddeb7532f807f6510e4bea7c3e5906367ef7",
    },
    MigratedLanguageCase {
        extractor: &CExtractor,
        file_path: "region.c",
        grammar_key: "c",
        line_prefix: " ",
        trailing_item: "int tiny(void) { return 1; }\n",
        expected_digest: "c3f4365c804cb93f3212a996cb6ec963539088d560a79e381360cfe053b4cf2e",
    },
    MigratedLanguageCase {
        extractor: &VbNetExtractor,
        file_path: "region.vb",
        grammar_key: "vbnet",
        line_prefix: " ",
        trailing_item: "Class Tiny : End Class\n",
        expected_digest: "6ed000e96a823ff94d16457a9329a00c3482511771d8654481ab52b447b8b903",
    },
    MigratedLanguageCase {
        extractor: &ScalaExtractor,
        file_path: "region.scala",
        grammar_key: "scala",
        line_prefix: " ",
        trailing_item: "def tiny(x: Int): Int = x + 1\n",
        expected_digest: "3f4c5752a3a8dd16f6d8573af10e58daf88e00e03f103873fe55f13255d97e32",
    },
    MigratedLanguageCase {
        extractor: &KotlinExtractor,
        file_path: "region.kt",
        grammar_key: "kotlin",
        line_prefix: " ",
        trailing_item: "fun tiny() {}\n",
        expected_digest: "527d73458a4cb72635ad82841faca3a4d01bbd75e7a89577d716682e8a37d466",
    },
    MigratedLanguageCase {
        extractor: &CSharpExtractor,
        file_path: "region.cs",
        grammar_key: "c_sharp",
        line_prefix: " ",
        trailing_item: "public class Tiny {}\n",
        expected_digest: "6159dd5250de972adb71758ce4f8a8e934096a9c4d079f254fcbb851de3afd08",
    },
    MigratedLanguageCase {
        extractor: &DartExtractor,
        file_path: "region.dart",
        grammar_key: "dart",
        line_prefix: " ",
        trailing_item: "void tiny() {}\n",
        expected_digest: "7f3db96be6ab8e54a95302c1de2203b556a38d16c5c19a41f203dfe1c829dacc",
    },
];

/// Large inputs with one small declaration must preserve canonical bytes
/// without allocating a second copy of the document.
#[test]
fn parsed_walks_preserve_canonical_rows_and_borrow_source() {
    let mut failures = Vec::new();
    for case in MIGRATED_LANGUAGE_CASES {
        let source = regional_fixture_padded(case.line_prefix, case.trailing_item);
        assert!(
            (1_000_000..=2_000_000).contains(&source.len()),
            "{} fixture must remain 1–2 MiB, got {} bytes",
            case.file_path,
            source.len()
        );
        let cold = case
            .extractor
            .extract_artifact(case.file_path, &source)
            .result;
        let tree = parse_with_grammar(case.grammar_key, &source);
        let (parsed, walk_bytes) =
            measure_allocation(|| extract_parsed(case.extractor, case.file_path, &source, &tree));
        let cold_digest = canonical_digest(&cold);
        let parsed_digest = canonical_digest(&parsed.result);
        let budget = (REGIONAL_BASE_BUDGET + case.trailing_item.len() * 32).min(source.len() / 2);
        if !cold.errors.is_empty() {
            failures.push(format!("{} cold errors: {:?}", case.file_path, cold.errors));
        }
        if !parsed.result.errors.is_empty() {
            failures.push(format!(
                "{} parsed errors: {:?}",
                case.file_path, parsed.result.errors
            ));
        }
        if cold_digest != parsed_digest {
            failures.push(format!(
                "{} cold and parsed canonical rows differ",
                case.file_path
            ));
        }
        if cold_digest != case.expected_digest {
            failures.push(format!(
                "{} canonical row bytes changed: expected {} got {cold_digest}",
                case.file_path, case.expected_digest
            ));
        }
        if walk_bytes > budget {
            failures.push(format!(
                "{} allocated {walk_bytes} bytes for a {} byte source; \
                 budget is {budget} bytes",
                case.file_path,
                source.len(),
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
