//! `tracedecay_dead_code` as a caller sees it: one production MCP `tools/call`
//! against a source file whose uncalled symbols are known by reading the file.
//!
//! `src/lib.rs` is the census. These symbols are dead, in source order:
//!
//! | line | name             | why it is dead                                      |
//! |------|------------------|-----------------------------------------------------|
//! | 7    | `caller`         | private function, nothing calls it                  |
//! | 14   | `dead_inline`    | `#[inline]` is an annotation, not a caller         |
//! | 16   | `dead_plain`     | private function, nothing calls it                  |
//! | 23   | `test_prefixed`  | a `test` name outside a test file is not a test     |
//! | 34   | `unused_method`  | private method, nothing calls it                    |
//!
//! These are in the same file and must not appear unless an argument opts in:
//! `main` (entry-point name), `called_helper` (called from `main` and
//! `caller`), `published_unused` (public, and `include_public` defaults to
//! false), `slope_excludes_lfe` (`#[test]`), `async_suite_case`
//! (`#[tokio::test]`), `parameterized_case` (`#[rstest]`).

use std::collections::HashSet;
use std::fs;

use serde_json::{Value, json};

use crate::support::{
    extract_text, production_composition_fixture_with_sources, refusal_problem,
    wait_for_current_graph,
};

const LIB_RS: &str = r#"fn main() {
    called_helper();
}

fn called_helper() {}

fn caller() {
    called_helper();
}

pub fn published_unused() {}

#[inline]
fn dead_inline() {}

fn dead_plain() -> i32 {
    1
}

#[test]
fn slope_excludes_lfe() {}

fn test_prefixed() {}

#[tokio::test]
async fn async_suite_case() {}

#[rstest]
fn parameterized_case() {}

struct Widget;

impl Widget {
    fn unused_method(&self) {}
}
"#;

fn private_dead_symbols() -> Value {
    json!([
        {
            "name": "caller",
            "kind": "function",
            "file": "src/lib.rs",
            "line": 7,
            "signature": "fn caller()"
        },
        {
            "name": "dead_inline",
            "kind": "function",
            "file": "src/lib.rs",
            "line": 14,
            "signature": "fn dead_inline()"
        },
        {
            "name": "dead_plain",
            "kind": "function",
            "file": "src/lib.rs",
            "line": 16,
            "signature": "fn dead_plain() -> i32"
        },
        {
            "name": "test_prefixed",
            "kind": "function",
            "file": "src/lib.rs",
            "line": 23,
            "signature": "fn test_prefixed()"
        },
        {
            "name": "unused_method",
            "kind": "method",
            "file": "src/lib.rs",
            "line": 34,
            "signature": "fn unused_method(&self)"
        }
    ])
}

fn symbol_ids(payload: &Value) -> Vec<String> {
    payload["symbols"]
        .as_array()
        .unwrap_or_else(|| panic!("dead_code must return symbols: {payload}"))
        .iter()
        .map(|symbol| {
            symbol["id"]
                .as_str()
                .unwrap_or_else(|| panic!("dead_code symbol has no id: {symbol}"))
                .to_owned()
        })
        .collect()
}

fn census(payload: &Value) -> Value {
    let mut symbols = payload["symbols"].clone();
    let Some(list) = symbols.as_array_mut() else {
        panic!("dead_code must return symbols: {payload}");
    };
    for symbol in list {
        let Some(symbol) = symbol.as_object_mut() else {
            panic!("dead_code symbol must be an object: {payload}");
        };
        symbol.remove("id");
    }
    symbols
}

fn assert_occurrence_ids(payload: &Value) {
    let ids = symbol_ids(payload);
    assert!(
        !ids.is_empty(),
        "a non-empty census must name each symbol with an occurrence id: {payload}"
    );
    for id in &ids {
        assert!(
            id.starts_with("symbol.v1.") && id.len() > "symbol.v1.".len(),
            "dead_code id must be a symbol occurrence, got {id}: {payload}"
        );
    }
    let unique = ids.iter().collect::<HashSet<_>>();
    assert_eq!(
        unique.len(),
        ids.len(),
        "dead_code ids must identify one symbol each: {ids:?}"
    );
}

fn markdown_without_ids(markdown: &str) -> String {
    let mut lines = markdown
        .lines()
        .filter(|line| !line.trim_start().starts_with("**id:**"))
        .collect::<Vec<_>>();
    if lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

async fn call_dead_code(
    fixture: &crate::support::ProductionCompositionFixture,
    arguments: Value,
) -> Value {
    let response = fixture
        .harness
        .call_tool(&fixture.project_root, "tracedecay_dead_code", arguments)
        .await
        .expect("production MCP tools/call");
    assert!(
        response.error.is_none(),
        "tracedecay_dead_code failed: {:?}",
        response.error
    );
    let result = response
        .result
        .expect("tracedecay_dead_code returned a production MCP result");
    let text = extract_text(&result);
    serde_json::from_str(text)
        .unwrap_or_else(|error| panic!("tracedecay_dead_code JSON payload ({error}):\n{text}"))
}

#[tokio::test]
async fn dead_code_reports_only_the_uncalled_private_symbols() {
    let fixture = production_composition_fixture_with_sources(|project| {
        fs::create_dir_all(project.join("src")).unwrap();
        fs::write(project.join("src/lib.rs"), LIB_RS).unwrap();
    })
    .await;
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production dead-code server");
    wait_for_current_graph(&server).await;

    let payload = call_dead_code(&fixture, json!({"format": "json"})).await;
    assert_eq!(payload["dead_code_count"], 5, "{payload}");
    assert_eq!(census(&payload), private_dead_symbols(), "{payload}");
    assert_occurrence_ids(&payload);

    let with_public =
        call_dead_code(&fixture, json!({"include_public": true, "format": "json"})).await;
    assert_eq!(with_public["dead_code_count"], 6, "{with_public}");
    assert_eq!(
        census(&with_public),
        json!([
            {
                "name": "caller",
                "kind": "function",
                "file": "src/lib.rs",
                "line": 7,
                "signature": "fn caller()"
            },
            {
                "name": "published_unused",
                "kind": "function",
                "file": "src/lib.rs",
                "line": 11,
                "signature": "pub fn published_unused()"
            },
            {
                "name": "dead_inline",
                "kind": "function",
                "file": "src/lib.rs",
                "line": 14,
                "signature": "fn dead_inline()"
            },
            {
                "name": "dead_plain",
                "kind": "function",
                "file": "src/lib.rs",
                "line": 16,
                "signature": "fn dead_plain() -> i32"
            },
            {
                "name": "test_prefixed",
                "kind": "function",
                "file": "src/lib.rs",
                "line": 23,
                "signature": "fn test_prefixed()"
            },
            {
                "name": "unused_method",
                "kind": "method",
                "file": "src/lib.rs",
                "line": 34,
                "signature": "fn unused_method(&self)"
            }
        ]),
        "{with_public}"
    );

    let methods = call_dead_code(&fixture, json!({"kinds": ["method"], "format": "json"})).await;
    assert_eq!(methods["dead_code_count"], 1, "{methods}");
    assert_eq!(
        census(&methods),
        json!([
            {
                "name": "unused_method",
                "kind": "method",
                "file": "src/lib.rs",
                "line": 34,
                "signature": "fn unused_method(&self)"
            }
        ]),
        "{methods}"
    );

    let first = call_dead_code(&fixture, json!({"limit": 1, "format": "json"})).await;
    assert_eq!(first["dead_code_count"], 1, "{first}");
    assert_eq!(
        census(&first),
        json!([
            {
                "name": "caller",
                "kind": "function",
                "file": "src/lib.rs",
                "line": 7,
                "signature": "fn caller()"
            }
        ]),
        "{first}"
    );

    let clamped = call_dead_code(&fixture, json!({"limit": 0, "format": "json"})).await;
    assert_eq!(clamped["dead_code_count"], 1, "{clamped}");
    assert_eq!(
        census(&clamped),
        json!([
            {
                "name": "caller",
                "kind": "function",
                "file": "src/lib.rs",
                "line": 7,
                "signature": "fn caller()"
            }
        ]),
        "limit 0 is clamped to 1 and still returns the first dead symbol: {clamped}"
    );

    let markdown = fixture
        .harness
        .call_tool(&fixture.project_root, "tracedecay_dead_code", json!({}))
        .await
        .expect("production MCP tools/call");
    assert!(
        markdown.error.is_none(),
        "default dead_code failed: {:?}",
        markdown.error
    );
    let markdown = markdown
        .result
        .expect("default dead_code returned a production MCP result");
    let markdown = extract_text(&markdown);
    assert_eq!(
        markdown_without_ids(markdown),
        "\
freshness: fresh
**dead_code_count:** 5

## symbols
**file:** src/lib.rs

- **caller**
  **kind:** function
  **line:** 7
  **signature:** `fn caller()`
- **dead_inline**
  **kind:** function
  **line:** 14
  **signature:** `fn dead_inline()`
- **dead_plain**
  **kind:** function
  **line:** 16
  **signature:** `fn dead_plain() -> i32`
- **test_prefixed**
  **kind:** function
  **line:** 23
  **signature:** `fn test_prefixed()`
- **unused_method**
  **kind:** method
  **line:** 34
  **signature:** `fn unused_method(&self)`"
    );
    let id_lines = markdown
        .lines()
        .filter(|line| line.trim_start().starts_with("**id:**"))
        .count();
    assert_eq!(
        id_lines, 5,
        "default markdown must identify each symbol:\n{markdown}"
    );

    fixture.harness.shutdown().await;
}

const TYPES_TS: &str = r#"export interface ApplicationFabric {
  list(): readonly string[];
  listHosts(): readonly string[];
}

export function unusedExport(): void {}

export function listAll(fabric: any): void {
  fabric.list(hostCeilings);
}

export const hostCeilings = Object.keys({ cpu: 1 });
"#;

const CORE_TEST_TS: &str = r#"import { test } from "node:test";

test("local resources keep object identity", async () => {});
"#;

fn names_kinds_lines(payload: &Value) -> Vec<(String, String, u64)> {
    payload["symbols"]
        .as_array()
        .unwrap_or_else(|| panic!("dead_code must return symbols: {payload}"))
        .iter()
        .map(|symbol| {
            (
                symbol["name"].as_str().unwrap_or_default().to_owned(),
                symbol["kind"].as_str().unwrap_or_default().to_owned(),
                symbol["line"].as_u64().unwrap_or_default(),
            )
        })
        .collect()
}

/// A node:test callback is a test the runner invokes, and a member an
/// unresolved call names (`fabric.list(...)` on an untyped receiver) may be
/// called, so neither is dead. The report includes the member with no callers.
#[tokio::test]
async fn dead_code_keeps_typescript_test_callbacks_and_unresolved_call_targets() {
    let fixture = production_composition_fixture_with_sources(|project| {
        fs::create_dir_all(project.join("src")).unwrap();
        fs::create_dir_all(project.join("test")).unwrap();
        fs::write(project.join("src/types.ts"), TYPES_TS).unwrap();
        fs::write(project.join("test/core.test.ts"), CORE_TEST_TS).unwrap();
    })
    .await;
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production dead-code server");
    wait_for_current_graph(&server).await;

    let payload = call_dead_code(&fixture, json!({"include_public": true, "format": "json"})).await;
    let expected = [
        ("listHosts", "method", 3),
        ("unusedExport", "function", 6),
        ("listAll", "function", 8),
    ]
    .map(|(name, kind, line)| (name.to_owned(), kind.to_owned(), line))
    .to_vec();
    assert_eq!(names_kinds_lines(&payload), expected, "{payload}");

    let refused = fixture
        .harness
        .call_tool(
            &fixture.project_root,
            "tracedecay_dead_code",
            json!({"kinds": ["constant"], "format": "json"}),
        )
        .await
        .expect("production MCP tools/call")
        .result
        .expect("MCP result for an unknown dead-code kind");
    let problem = refusal_problem(&refused);
    assert_eq!(
        problem["code"], "application.surface.invalid_request",
        "{problem}"
    );
    let message = problem["message"]
        .as_str()
        .expect("argument refusal message");
    let (detail, accepted) = message
        .split_once("accepted kinds: ")
        .expect("accepted kinds in the refusal message");
    assert!(detail.contains("unknown node kind `constant`"), "{problem}");
    let accepted = accepted.split(", ").collect::<HashSet<_>>();
    assert!(
        accepted.contains("function") && accepted.contains("module"),
        "{problem}"
    );
    assert!(
        !accepted.contains("const") && !accepted.contains("static"),
        "{problem}"
    );

    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn dead_code_declines_constants_read_in_their_declaring_file() {
    let fixture = production_composition_fixture_with_sources(|project| {
        let source = project.join("packages/application/src");
        fs::create_dir_all(&source).unwrap();
        fs::write(
            source.join("contract.ts"),
            r#"const schemas = new WeakSet<object>();
export const APPLICATION_HOST_PATH = "/host";

export function register(schema: object, path: string) {
  if (path === APPLICATION_HOST_PATH) schemas.add(schema);
  return schemas.has(schema);
}
"#,
        )
        .unwrap();
    })
    .await;
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production dead-code server");
    wait_for_current_graph(&server).await;

    for (kinds, kind) in [
        (json!(["const"]), "const"),
        (json!(["static"]), "static"),
        (json!(["function", "const"]), "const"),
    ] {
        let refused = fixture
            .harness
            .call_tool(
                &fixture.project_root,
                "tracedecay_dead_code",
                json!({
                    "include_public": true, "path": "packages", "kinds": kinds, "format": "json"
                }),
            )
            .await
            .expect("production MCP tools/call")
            .result
            .expect("MCP result for an unsupported dead-code kind");
        let problem = refusal_problem(&refused);
        assert_eq!(problem["code"], "code-graph-invalid-request", "{problem}");
        let message = problem["message"].as_str().expect("graph refusal message");
        assert!(message.contains(&format!("`{kind}`")), "{problem}");
        assert!(
            message.contains("reads within the declaring file"),
            "{problem}"
        );
    }

    let all = call_dead_code(
        &fixture,
        json!({"include_public": true, "path": "packages", "kinds": [], "format": "json"}),
    )
    .await;
    let reported = names_kinds_lines(&all);
    assert!(
        reported.iter().any(|(name, _, _)| name == "register"),
        "{all}"
    );
    assert!(
        reported.iter().all(|(name, kind, _)| {
            !matches!(kind.as_str(), "const" | "static")
                && !matches!(name.as_str(), "schemas" | "APPLICATION_HOST_PATH")
        }),
        "{all}"
    );

    fixture.harness.shutdown().await;
}

const ORPHAN_MODULE_RS: &str = "mod orphan_module {}\n";

const README_MD: &str = "# Guide\n\n## Usage\n\nRun it.\n";

const SETTINGS_TOML: &str = "[server]\nport = 8080\n";

const PACKAGE_JSON: &str = r#"{ "name": "fixture", "private": true, "engines": { "node": ">=22" } }
"#;

/// Markdown headings and TOML tables share the Rust module kind.
#[tokio::test]
async fn dead_code_skips_data_file_symbols() {
    let fixture = production_composition_fixture_with_sources(|project| {
        fs::create_dir_all(project.join("src")).unwrap();
        fs::create_dir_all(project.join("config")).unwrap();
        fs::write(project.join("src/lib.rs"), ORPHAN_MODULE_RS).unwrap();
        fs::write(project.join("README.md"), README_MD).unwrap();
        fs::write(project.join("config/settings.toml"), SETTINGS_TOML).unwrap();
        fs::write(project.join("package.json"), PACKAGE_JSON).unwrap();
    })
    .await;
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production dead-code server");
    wait_for_current_graph(&server).await;

    for kinds in [json!(["module"]), json!([])] {
        let report = call_dead_code(
            &fixture,
            json!({"include_public": true, "kinds": kinds, "format": "json"}),
        )
        .await;
        assert_eq!(
            names_kinds_lines(&report),
            vec![("orphan_module".to_owned(), "module".to_owned(), 1)],
            "{report}"
        );
    }

    fixture.harness.shutdown().await;
}

#[tokio::test]
async fn dead_code_distinguishes_unused_direct_calls_and_callback_values() {
    let fixture = production_composition_fixture_with_sources(|project| {
        let source = project.join("callback_probe");
        fs::create_dir_all(&source).unwrap();
        fs::write(
            source.join("functions.ts"),
            r#"function increment(x: number) { return x + 1; }
function direct(x: number) { return x + 2; }
function registered(x: number) { return x + 3; }
function aliased(x: number) { return x + 4; }
function shadowed(x: number) { return x + 5; }
function unrelated(x: number) { return x * 9; }
function _local(shadowed: (x: number) => number) { return [1].map(shadowed); }
export function install() {
    register({ run: registered });
    register({ retry: registered });
}
it("component", () => {
    function Greeting() { return "hello"; }
    render(Greeting);
});
const preparations = [aliased];
console.log(direct(1), [1].map(increment));
// console.log(unrelated(1));
"#,
        )
        .unwrap();
        fs::write(
            source.join("callback.py"),
            r#"from helpers import _imported_only

def _increment(x): return x + 1

def _direct(x): return x + 2

def _registered(x): return x + 3

def _unrelated(x): return x * 9

print(_direct(1), list(map(_increment, [1])))
register(type=_registered)

class Reader:
    def start(self):
        self._peek()
        Thread(target=self._drain)
        Thread(target=self.child._other)
    def _peek(self): pass
    def _drain(self): pass
    def _other(self): pass
    @model_validator(mode="after")
    def _validate(self): pass

class Other:
    def start(self):
        self = Reader()
        self._rebound()
        Thread(target=self._shadowed)
    def _rebound(self): pass
    def _shadowed(self): pass

# print(_unrelated(1))
"#,
        )
        .unwrap();
        fs::write(
            source.join("commands.cpp"),
            r#"struct Command { const char *name; int (*run)(); };
static int help();
static int update() { return 0; }
static int version() { return 1; }
static int spare() { return 2; }
static const Command commands[] = {
    {"spare", help}, {"update", update}, {"version", &version}
};
static int help() { return 3; }
"#,
        )
        .unwrap();
        // The sanitizer can remove a whole expression after a sensitive
        // assignment key. Absence of incoming calls is then inconclusive.
        fs::write(
            source.join("redacted.py"),
            r#"class Stream:
    def _peek_next(self): return 1
    def consume(self):
        token = self._peek_next()
        return token
"#,
        )
        .unwrap();
        fs::write(source.join("helpers.py"), "def _imported_only(): pass\n").unwrap();
        fs::write(
            source.join("lib.rs"),
            r#"fn increment(x: i32) -> i32 { x + 1 }
fn direct(x: i32) -> i32 { x + 2 }
fn unrelated(x: i32) -> i32 { x * 9 }
fn main() { println!("{} {}", direct(1), [1].into_iter().map(increment).sum::<i32>()); }
// fn call_unrelated() { unrelated(1); }
struct Guard;
impl Drop for Guard { fn drop(&mut self) {} }
trait Run { fn dispatch(&self); }
impl Run for Guard { fn dispatch(&self) {} }
impl Guard { fn spare_method(&self) {} }
fn registered_case() {}
suite! { registered_case, }
mod callback_tests {
    fn seen_of(n: i32) -> i32 { n }
    fn install() { let _ = Some(0).map(seen_of); }
}
mod other { fn seen_of(n: i32) -> i32 { n } }
"#,
        )
        .unwrap();
        fs::write(
            source.join("ui.tsx"),
            r#"function RemoteButton() { return null; }
function NotRendered() { return null; }
export function App() { return <RemoteButton />; }
// <NotRendered />
"#,
        )
        .unwrap();
        fs::write(
            source.join("handlers.js"),
            r#"function jsHandler(x) { return x + 1; }
function jsOrphan(x) { return x * 9; }
register({ onChange: jsHandler });
// register({ onChange: jsOrphan });
"#,
        )
        .unwrap();
        fs::write(
            source.join("menu.swift"),
            r#"class Menu {
    @objc private func openSettings() {}
    @objc private func spareSelector() {}
    private func configureMenu() {
        register(#selector(Menu.openSettings))
        // register(#selector(Menu.spareSelector))
    }
}
"#,
        )
        .unwrap();
    })
    .await;
    let server = fixture
        .harness
        .server(&fixture.project_root)
        .expect("production dead-code server");
    wait_for_current_graph(&server).await;
    let report = call_dead_code(
        &fixture,
        json!({"path":"callback_probe", "format":"json", "limit":100}),
    )
    .await;
    let reported = report["symbols"].as_array().expect("dead-code symbols");
    let contains = |file: &str, name: &str| {
        reported.iter().any(|symbol| {
            symbol["file"] == format!("callback_probe/{file}") && symbol["name"] == name
        })
    };
    for (file, live, dead) in [
        (
            "functions.ts",
            &["increment", "direct", "registered", "aliased", "Greeting"][..],
            &["unrelated", "shadowed"][..],
        ),
        (
            "callback.py",
            &[
                "_increment",
                "_direct",
                "_registered",
                "_peek",
                // An unresolved receiver call vetoes a dead-code hint even
                // though it cannot establish a caller edge to this method.
                "_rebound",
                "_drain",
                "_validate",
            ],
            &["_unrelated", "_other", "_shadowed"],
        ),
        ("helpers.py", &[], &["_imported_only"]),
        ("redacted.py", &["_peek_next"], &[]),
        ("commands.cpp", &["help", "update", "version"], &["spare"]),
        (
            "lib.rs",
            &["increment", "direct", "drop", "registered_case"],
            &["unrelated", "spare_method"],
        ),
        ("ui.tsx", &["RemoteButton"], &["NotRendered"]),
        ("handlers.js", &["jsHandler"], &["jsOrphan"]),
        ("menu.swift", &["openSettings"], &["spareSelector"]),
    ] {
        for name in live {
            assert!(!contains(file, name), "{file} {name}: {report}");
        }
        for name in dead {
            assert!(contains(file, name), "{file} {name}: {report}");
        }
    }
    let callbacks = reported
        .iter()
        .filter(|symbol| symbol["name"] == "seen_of")
        .map(|symbol| symbol["line"].as_u64().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(callbacks, vec![17], "{report}");
    // The trait declaration may still be a candidate. The implementation
    // on line 9 is the implicit dispatch target.
    assert!(
        reported
            .iter()
            .all(|symbol| { symbol["name"] != "dispatch" || symbol["line"] != 9 }),
        "{report}"
    );
    fixture.harness.shutdown().await;
}
