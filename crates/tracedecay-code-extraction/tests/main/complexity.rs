use tracedecay_code_extraction::parsed_extraction::ParsedExtractionScope;
use tracedecay_code_extraction::{
    LanguageExtractor, RustExtractor, TypeScriptExtractor, ts_provider,
};
use tracedecay_domain::{ComplexityAnalysisV1, Node, NodeKind};

fn function_complexity(extractor: &dyn LanguageExtractor, path: &str, source: &str) -> Node {
    let key = extractor.retained_grammar_key(path);
    let tree = ts_provider::parse_extractor_source(&key, extractor.language_name(), source)
        .expect("parse function");
    assert!(
        !tree.root_node().has_error(),
        "invalid {path} fixture: {source}"
    );
    let result = extractor
        .extract_parsed_artifact_prepared(
            path,
            source,
            source,
            &tree,
            ParsedExtractionScope::FullDocument,
        )
        .artifact
        .result;
    assert!(result.errors.is_empty(), "{path}: {:?}", result.errors);
    let node = result
        .nodes
        .into_iter()
        .find(|node| node.kind == NodeKind::Function)
        .expect("fixture declares a function");
    assert_eq!(node.complexity_analysis, ComplexityAnalysisV1::Complete);
    node
}

fn rust_fn_complexity(source: &str) -> Node {
    function_complexity(&RustExtractor, "body.rs", source)
}

#[test]
fn syntax_and_name_counts_share_the_extracted_function() {
    let node = rust_fn_complexity(
        "fn check(v: Option<i32>) { if v.is_some() { assert!(true); v.unwrap(); } }",
    );
    assert_eq!(
        (node.branches, node.assertions, node.unchecked_calls),
        (1, 1, 1)
    );
}

// ── Branch counting ─────────────────────────────────────────────────────────

#[test]
fn test_complexity_no_branches() {
    let m = rust_fn_complexity("fn simple() { let x = 1; }");
    assert_eq!(m.branches, 0);
    assert_eq!(m.loops, 0);
    assert_eq!(m.returns, 0);
}

#[test]
fn test_complexity_single_if() {
    let m = rust_fn_complexity(
        r#"
fn check(x: i32) {
    if x > 0 {
        println!("positive");
    }
}
"#,
    );
    assert_eq!(m.branches, 1, "single if = 1 branch");
}

#[test]
fn test_complexity_if_else() {
    let m = rust_fn_complexity(
        r#"
fn check(x: i32) {
    if x > 0 {
        println!("positive");
    } else {
        println!("non-positive");
    }
}
"#,
    );
    // if + else_clause
    assert!(
        m.branches >= 2,
        "if/else = at least 2 branches, got {}",
        m.branches
    );
}

#[test]
fn test_complexity_match_arms() {
    let m = rust_fn_complexity(
        r#"
fn classify(x: i32) -> &'static str {
    match x {
        0 => "zero",
        1..=9 => "small",
        _ => "big",
    }
}
"#,
    );
    assert!(
        m.branches >= 3,
        "match with 3 arms = at least 3 branches, got {}",
        m.branches
    );
}

// ── Loop counting ───────────────────────────────────────────────────────────

#[test]
fn test_complexity_for_loop() {
    let m = rust_fn_complexity(
        r#"
fn sum(items: &[i32]) -> i32 {
    let mut s = 0;
    for &x in items {
        s += x;
    }
    s
}
"#,
    );
    assert_eq!(m.loops, 1);
}

#[test]
fn test_complexity_while_loop() {
    let m = rust_fn_complexity(
        r#"
fn countdown(mut n: i32) {
    while n > 0 {
        n -= 1;
    }
}
"#,
    );
    assert_eq!(m.loops, 1);
}

#[test]
fn test_complexity_loop_keyword() {
    let m = rust_fn_complexity(
        r#"
fn infinite() {
    loop {
        break;
    }
}
"#,
    );
    assert_eq!(m.loops, 1);
}

// ── Return / early exit counting ────────────────────────────────────────────

#[test]
fn test_complexity_return_and_break() {
    let m = rust_fn_complexity(
        r#"
fn find(items: &[i32], target: i32) -> Option<usize> {
    for (i, &val) in items.iter().enumerate() {
        if val == target {
            return Some(i);
        }
    }
    None
}
"#,
    );
    assert_eq!(m.returns, 1, "expected the single early return");
}

// ── Nesting depth ───────────────────────────────────────────────────────────

#[test]
fn test_complexity_nesting_depth() {
    let m = rust_fn_complexity(
        r#"
fn deep(x: i32) {
    if x > 0 {
        for i in 0..x {
            if i > 5 {
                println!("deep");
            }
        }
    }
}
"#,
    );
    assert!(
        m.max_nesting >= 3,
        "expected nesting >= 3, got {}",
        m.max_nesting
    );
}

#[test]
fn test_complexity_flat_function() {
    let m = rust_fn_complexity(
        r#"
fn flat() {
    let a = 1;
    let b = 2;
    let c = a + b;
}
"#,
    );
    // The function body block itself counts as nesting level 1
    assert!(
        m.max_nesting <= 1,
        "flat function should have low nesting, got {}",
        m.max_nesting
    );
}

// ── Unsafe blocks ───────────────────────────────────────────────────────────

#[test]
fn test_complexity_unsafe_block() {
    let m = rust_fn_complexity(
        r#"
fn dangerous() {
    unsafe {
        std::ptr::null::<i32>().read();
    }
    unsafe {
        std::ptr::null::<i32>().read();
    }
}
"#,
    );
    assert_eq!(m.unsafe_blocks, 2, "expected 2 unsafe blocks");
}

// ── Unchecked calls (unwrap/expect) ─────────────────────────────────────────

#[test]
fn test_complexity_unwrap_detection() {
    let m = rust_fn_complexity(
        r#"
fn risky(v: Option<i32>) -> i32 {
    v.unwrap()
}
"#,
    );
    assert_eq!(
        m.unchecked_calls, 1,
        "expected the single unwrap to be detected"
    );
}

#[test]
fn test_complexity_no_unchecked() {
    let m = rust_fn_complexity(
        r#"
fn safe(v: Option<i32>) -> i32 {
    v.unwrap_or(0)
}
"#,
    );
    // unwrap_or is NOT in the unchecked list
    assert_eq!(m.unchecked_calls, 0, "unwrap_or should not be flagged");
}

// ── Assertion detection ─────────────────────────────────────────────────────

#[test]
fn test_complexity_assert_macro() {
    let m = rust_fn_complexity(
        r#"
fn checked(x: i32) {
    assert!(x > 0);
    assert_eq!(x, 42);
    debug_assert!(x < 100);
}
"#,
    );
    assert!(
        m.assertions >= 3,
        "expected >= 3 assertions, got {}",
        m.assertions
    );
}

#[test]
fn rust_counts_only_the_invoked_macros() {
    let m = rust_fn_complexity(
        "fn check(x: i32) { debug_assert_ne!(x, 0); unwrap!(x); log!(assert_eq, expect); }",
    );
    assert_eq!((m.assertions, m.unchecked_calls), (1, 1));
}

#[test]
fn rust_counts_chained_methods_by_name() {
    let m = rust_fn_complexity(
        r#"fn check(assert: Option<i32>) { assert.as_ref().expect("missing"); }"#,
    );
    assert_eq!((m.unchecked_calls, m.assertions), (1, 0));
}

#[test]
fn typescript_counts_direct_and_member_assertions_by_callee() {
    let m = function_complexity(
        &TypeScriptExtractor,
        "body.ts",
        "function check(x: number) { expect(x); checks.strictEqual(x, 1); checks.unwrap(); }",
    );
    assert_eq!((m.assertions, m.unchecked_calls), (2, 0));
}

#[cfg(feature = "lang-lua")]
#[test]
fn lua_counts_only_the_direct_assertion_call() {
    let m = function_complexity(
        &tracedecay_code_extraction::LuaExtractor,
        "body.lua",
        "function check(x) assert_true(x); log(assert_false) end",
    );
    assert_eq!(m.assertions, 1);
}

// ── Combined complexity ─────────────────────────────────────────────────────

#[test]
fn test_complexity_combined() {
    let m = rust_fn_complexity(
        r#"
fn complex(data: &[Option<i32>]) -> i32 {
    let mut sum = 0;
    for item in data {
        if let Some(val) = item {
            match val {
                0 => continue,
                n if *n < 0 => {
                    unsafe { std::ptr::read(n) };
                }
                n => {
                    sum += n.checked_add(1).unwrap();
                }
            }
        }
    }
    assert!(sum >= 0);
    sum
}
"#,
    );
    assert!(m.branches >= 2, "branches: {}", m.branches);
    assert!(m.loops >= 1, "loops: {}", m.loops);
    assert!(m.unsafe_blocks >= 1, "unsafe: {}", m.unsafe_blocks);
    assert!(m.unchecked_calls >= 1, "unchecked: {}", m.unchecked_calls);
    assert!(m.assertions >= 1, "assertions: {}", m.assertions);
    assert!(m.max_nesting >= 3, "nesting: {}", m.max_nesting);
}
