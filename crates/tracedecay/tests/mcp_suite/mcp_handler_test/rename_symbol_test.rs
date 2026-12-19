//! `tracedecay_rename_symbol` as a host calls it: one `tools/call` on the
//! production MCP server the daemon composition mounts.
//!
//! The preview (`tracedecay_rename_preview`) reports the exact node identity;
//! the apply consumes it and must succeed only while that evidence still
//! matches the live tree: staleness refuses, invalid targets are denied, and a
//! publication failure leaves every file byte-identical to its preimage.

use crate::support::{
    ProductionSourceEditFixture, close_production_source_edit_fixture, extract_first_json_content,
    init_production_source_edit_project as init_test_project, test_temp_dir,
};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::time::Duration;
use tracedecay_contracts::retrieval::SymbolGraphScope;
use tracedecay_contracts::{
    CallableCodeSurfaceMeta, CodeCallersSurfaceRequest, CodeNavigationSurfaceRequest,
    CodeQueryScope, ResultProjection, RetrievalOrder, UNPINNED_LATEST_GENERATION_SENTINEL,
};
use tracedecay_domain::CodeGenerationId;

const REEXPORT_LIB: &str = "mod schema;\n\npub use schema::{install_schema};\n";
const REEXPORT_SCHEMA: &str = "pub fn install_schema() {}\n";

fn rust_reexport_project(project: &Path) {
    fs::create_dir_all(project.join("src")).unwrap();
    fs::write(
        project.join("Cargo.toml"),
        "[package]\nname = \"reexport_fixture\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    fs::write(project.join("src/lib.rs"), REEXPORT_LIB).unwrap();
    fs::write(project.join("src/schema.rs"), REEXPORT_SCHEMA).unwrap();
}

#[tokio::test]
async fn rust_reexport_dependency_without_calls_retains_the_importing_file() {
    let dir = test_temp_dir();
    let project = dir.path().join("project");
    rust_reexport_project(&project);
    let fixture = init_test_project(&project).await;
    let _node = preview_node(&fixture, "install_schema").await;

    let answer = call_json(
        &fixture,
        "tracedecay_file_dependents",
        json!({"file": "src/schema.rs"}),
    )
    .await;
    let evidence = &answer["outcome"]["value"];
    assert_eq!(
        evidence["payload"]["dependent_files"],
        json!(["src/lib.rs"]),
        "the re-export alone is a dependency: {answer}"
    );
    assert_eq!(evidence["coverage"]["completeness"], "complete", "{answer}");
    close_production_source_edit_fixture(fixture).await;
}

#[tokio::test]
async fn rust_reexport_rename_preserves_the_bound_site_through_guarded_apply() {
    let dir = test_temp_dir();
    let project = dir.path().join("project");
    rust_reexport_project(&project);
    let fixture = init_test_project(&project).await;
    let node = preview_node(&fixture, "install_schema").await;
    let preview = preview_rename(&fixture, &node, "create_schema").await;
    assert_eq!(visible_hazards(&preview), json!([]), "{preview}");
    assert!(
        preview["sites"].as_array().unwrap().iter().any(|site| {
            site["kind"] == "reexport"
                && site["file"] == "src/lib.rs"
                && site["expected_bytes"] == "install_schema"
                && site["replacement_bytes"] == "create_schema"
                && site["disposition"] == "changed"
        }),
        "the re-export must be an exact rename site: {preview}"
    );
    assert_eq!(
        fs::read_to_string(project.join("src/lib.rs")).unwrap(),
        REEXPORT_LIB
    );
    assert_eq!(
        fs::read_to_string(project.join("src/schema.rs")).unwrap(),
        REEXPORT_SCHEMA
    );

    let applied = call_json(
        &fixture,
        "tracedecay_rename_symbol",
        accepted_apply_args(&node, "create_schema", &preview, "rename.rust-reexport"),
    )
    .await;
    assert_eq!(applied["success"], true, "{applied}");
    assert_eq!(
        fs::read_to_string(project.join("src/lib.rs")).unwrap(),
        "mod schema;\n\npub use schema::{create_schema};\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("src/schema.rs")).unwrap(),
        "pub fn create_schema() {}\n"
    );
    close_production_source_edit_fixture(fixture).await;
}

#[tokio::test]
async fn rust_reexport_callers_keep_functions_without_module_declarations() {
    let dir = test_temp_dir();
    let project = dir.path().join("project");
    rust_reexport_project(&project);
    fs::write(
        project.join("src/lib.rs"),
        format!("{REEXPORT_LIB}\npub fn open() {{ install_schema(); }}\npub fn callback() -> impl Fn() {{ || install_schema() }}\n"),
    )
    .unwrap();
    fs::create_dir_all(project.join("consumer/src")).unwrap();
    fs::write(
        project.join("consumer/Cargo.toml"),
        "[package]\nname = \"consumer\"\nversion = \"0.1.0\"\nedition = \"2024\"\n\n[dependencies]\nreexport_fixture = { path = \"..\" }\n",
    )
    .unwrap();
    fs::write(
        project.join("consumer/src/lib.rs"),
        "use reexport_fixture::install_schema;\npub fn start() { install_schema(); }\n",
    )
    .unwrap();
    let fixture = init_test_project(&project).await;
    let node = preview_node(&fixture, "install_schema").await;
    let arguments = serde_json::to_value(CodeCallersSurfaceRequest {
        node_id: node["id"].as_str().unwrap().to_owned(),
        maximum_depth: 3,
        scope: SymbolGraphScope::default(),
        meta: CallableCodeSurfaceMeta {
            projection: ResultProjection::Evidence,
            order: RetrievalOrder::SourcePosition,
            cursor: None,
        },
    })
    .unwrap();
    let answer = call_json(&fixture, "tracedecay_callers", arguments).await;
    let evidence = &answer["outcome"]["value"];
    let mut callers = evidence["payload"]["items"]
        .as_array()
        .unwrap_or_else(|| panic!("caller items missing: {answer}"))
        .iter()
        .map(|item| {
            item["symbol"]["qualified_name"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect::<Vec<_>>();
    callers.sort();
    assert_eq!(
        callers,
        [
            "consumer/src/lib.rs::start",
            "src/lib.rs::callback",
            "src/lib.rs::open"
        ],
        "{answer}"
    );
    assert_eq!(evidence["coverage"]["completeness"], "complete", "{answer}");
    let references = call_json(
        &fixture,
        "tracedecay_code_references",
        serde_json::to_value(CodeNavigationSurfaceRequest {
            node_id: node["id"].as_str().unwrap().to_owned(),
            scope: CodeQueryScope::new(
                CodeGenerationId::new(UNPINNED_LATEST_GENERATION_SENTINEL).unwrap(),
                None,
            )
            .unwrap(),
            meta: CallableCodeSurfaceMeta {
                projection: ResultProjection::Evidence,
                order: RetrievalOrder::SourcePosition,
                cursor: None,
            },
        })
        .unwrap(),
    )
    .await;
    assert!(
        references["outcome"]["value"]["payload"]["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| {
                item["symbol"]["qualified_name"] == "src/lib.rs::schema"
                    && item["edge_kind"] == "uses"
            }),
        "public references retain the re-export owner that callers exclude: {references}"
    );
    close_production_source_edit_fixture(fixture).await;
}

const PRICING_BEFORE: &str = r#"//! pricing
pub struct LineItem {
    pub unit_price: u64,
    pub quantity: u32,
}

/// Grand total in cents.
pub fn compute_grand_total(items: &[LineItem]) -> u64 {
    let mut total = 0u64;
    for item in items {
        total += item.unit_price * item.quantity as u64;
    }
    total
}

pub fn tally(items: &[LineItem]) -> u64 {
    compute_grand_total(items)
}
"#;

const PRICING_AFTER: &str = r#"//! pricing
pub struct LineItem {
    pub unit_price: u64,
    pub quantity: u32,
}

/// Grand total in cents.
pub fn calculate_total_cents(items: &[LineItem]) -> u64 {
    let mut total = 0u64;
    for item in items {
        total += item.unit_price * item.quantity as u64;
    }
    total
}

pub fn tally(items: &[LineItem]) -> u64 {
    calculate_total_cents(items)
}
"#;

/// Single-hunk preview the dry run must return for `PRICING_BEFORE` → `PRICING_AFTER`.
/// The production server omits a trailing newline after the final context line.
const PRICING_DIFF: &str = "\
--- src/pricing.rs
@@ -5,14 +5,14 @@
 }
 
 /// Grand total in cents.
-pub fn compute_grand_total(items: &[LineItem]) -> u64 {
-    let mut total = 0u64;
-    for item in items {
-        total += item.unit_price * item.quantity as u64;
-    }
-    total
-}
-
-pub fn tally(items: &[LineItem]) -> u64 {
-    compute_grand_total(items)
+pub fn calculate_total_cents(items: &[LineItem]) -> u64 {
+    let mut total = 0u64;
+    for item in items {
+        total += item.unit_price * item.quantity as u64;
+    }
+    total
+}
+
+pub fn tally(items: &[LineItem]) -> u64 {
+    calculate_total_cents(items)
 }";

const ORDERS_BEFORE: &str = r#"//! orders
use crate::pricing::LineItem;

pub fn quantity(items: &[LineItem]) -> usize {
    items.len()
}
"#;

const ORDERS_CROSS_MODULE: &str = r#"//! orders
use crate::pricing::{LineItem, compute_grand_total};

pub fn order_total(items: &[LineItem]) -> u64 {
    compute_grand_total(items)
}
"#;

const BLOCKED_MESSAGE: &str =
    "rename blocked by stale, ambiguous, unsupported, or colliding evidence";

/// A pricing crate whose caller shares the target's module, so both declaration
/// and call are extraction-attested by the production graph. The nested module
/// deliberately contains no target spelling; cross-module unresolved names are
/// covered by a separate fail-closed hazard journey.
async fn rename_fixture(project: &Path) {
    fs::create_dir_all(project.join("src/nested")).unwrap();
    fs::write(
        project.join("Cargo.toml"),
        "[package]\nname = \"rename-fixture\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
    )
    .unwrap();
    fs::write(
        project.join("src/lib.rs"),
        "pub mod pricing;\npub mod nested;\n",
    )
    .unwrap();
    fs::write(project.join("src/nested/mod.rs"), "pub mod orders;\n").unwrap();
    fs::write(project.join("src/pricing.rs"), PRICING_BEFORE).unwrap();
    fs::write(project.join("src/nested/orders.rs"), ORDERS_BEFORE).unwrap();
}

fn assert_workspace_unchanged(project: &Path) {
    assert_eq!(
        fs::read_to_string(project.join("src/pricing.rs")).unwrap(),
        PRICING_BEFORE
    );
    assert_eq!(
        fs::read_to_string(project.join("src/nested/orders.rs")).unwrap(),
        ORDERS_BEFORE
    );
}

/// Caller-visible site fields. Identity digests and byte offsets are omitted
/// because they are addresses, not the rename the caller observes.
fn visible_sites(payload: &Value) -> Value {
    Value::Array(
        payload["sites"]
            .as_array()
            .map(|sites| {
                sites
                    .iter()
                    .map(|site| {
                        json!({
                            "kind": site["kind"],
                            "disposition": site["disposition"],
                            "file": site["file"],
                            "line": site["line"],
                            "expected_bytes": site["expected_bytes"],
                            "replacement_bytes": site["replacement_bytes"],
                            "reason": site["reason"],
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
    )
}

fn visible_hazards(payload: &Value) -> Value {
    Value::Array(
        payload["hazards"]
            .as_array()
            .map(|hazards| {
                hazards
                    .iter()
                    .map(|hazard| {
                        json!({
                            "kind": hazard["kind"],
                            "blocking": hazard["blocking"],
                            "message": hazard["message"],
                        })
                    })
                    .collect()
            })
            .unwrap_or_default(),
    )
}

/// One production `tools/call`. JSON is the public `format` a host requests
/// when it wants the structured payload; a protocol error is not a rename.
async fn call_json(
    fixture: &ProductionSourceEditFixture,
    tool_name: &str,
    arguments: Value,
) -> Value {
    let response = tools_call(fixture, tool_name, arguments)
        .await
        .unwrap_or_else(|error| panic!("{tool_name} did not answer tools/call: {error}"));
    let result = response
        .result
        .as_ref()
        .unwrap_or_else(|| panic!("{tool_name} returned no tools/call result: {response:?}"));
    extract_first_json_content(result)
}

async fn tools_call(
    fixture: &ProductionSourceEditFixture,
    tool_name: &str,
    mut arguments: Value,
) -> Result<tracedecay_mcp::JsonRpcResponse, String> {
    if let Some(object) = arguments.as_object_mut() {
        object
            .entry("format".to_owned())
            .or_insert_with(|| json!("json"));
    }
    let response = fixture
        .harness
        .call_tool(&fixture.project_root, tool_name, arguments)
        .await
        .map_err(|error| error.to_string())?;
    if let Some(error) = &response.error {
        return Err(format!("{error:?}"));
    }
    Ok(response)
}

/// Runs `tracedecay_rename_preview` for `symbol` and returns the exact node
/// identity the apply must be bound to.
async fn preview_node(fixture: &ProductionSourceEditFixture, symbol: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let search = loop {
        match tools_call(
            fixture,
            "tracedecay_search",
            json!({ "query": symbol, "prefer_symbol": true, "limit": 5, "format": "json" }),
        )
        .await
        {
            Ok(response) => {
                let result = response.result.as_ref().unwrap_or_else(|| {
                    panic!("exact symbol lookup returned no tools/call result: {response:?}")
                });
                break extract_first_json_content(result);
            }
            Err(error)
                if error.contains("code-graph-unavailable")
                    && tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Err(error) => panic!("exact symbol lookup failed: {error}"),
        }
    };
    let node_id = search["results"]
        .as_array()
        .and_then(|matches| {
            matches.iter().find_map(|result| {
                (result["display"]["name"].as_str() == Some(symbol))
                    .then(|| result["node_id"].as_str())
                    .flatten()
            })
        })
        .unwrap_or_else(|| {
            panic!("symbol {symbol:?} missing from production code graph: {search}")
        });
    let payload = call_json(
        fixture,
        "tracedecay_rename_preview",
        json!({ "node_id": node_id }),
    )
    .await;
    let node = payload["node"].clone();
    assert_eq!(node["id"], node_id, "preview node identity: {payload}");
    assert_eq!(
        node["name"], symbol,
        "preview must report the looked-up symbol: {payload}"
    );
    node
}

/// The apply arguments a caller assembles verbatim from the preview's node.
fn rename_args(node: &Value, new_name: &str) -> Value {
    json!({
        "node_id": node["id"],
        "qualified_name": node["qualified_name"],
        "kind": node["kind"],
        "file": node["file"],
        "old_name": node["name"],
        "new_name": new_name,
    })
}

async fn preview_rename(
    fixture: &ProductionSourceEditFixture,
    node: &Value,
    new_name: &str,
) -> Value {
    let payload = call_json(
        fixture,
        "tracedecay_rename_symbol",
        rename_args(node, new_name),
    )
    .await;
    assert_eq!(payload["success"], true, "rename preview: {payload}");
    assert_eq!(payload["dry_run"], true, "rename preview: {payload}");
    assert_eq!(
        payload["preview_digest"], payload["expected_state"],
        "rename preview must bind the exact candidate state: {payload}"
    );
    payload
}

fn accepted_apply_args(node: &Value, new_name: &str, preview: &Value, key: &str) -> Value {
    json!({
        "node_id": node["id"],
        "qualified_name": node["qualified_name"],
        "kind": node["kind"],
        "file": node["file"],
        "old_name": node["name"],
        "new_name": new_name,
        "dry_run": false,
        "expected_state": preview["expected_state"],
        "idempotency_key": key,
        "accepted_preview": {
            "preview_id": preview["preview_id"],
            "preview_digest": preview["preview_digest"],
            "plan_digest": preview["plan_digest"],
            "repository_revision": preview["repository_revision"],
            "graph_revision": preview["graph_revision"],
        },
    })
}

#[tokio::test]
async fn test_rename_symbol_dry_run_default_reports_plan_and_writes_nothing() {
    let dir = test_temp_dir();
    let project_root = dir.path().join("project");
    let project = project_root.as_path();
    rename_fixture(project).await;
    let cg = init_test_project(project).await;

    let node = preview_node(&cg, "compute_grand_total").await;
    assert_eq!(node["name"], "compute_grand_total");
    assert_eq!(node["kind"], "function");
    assert_eq!(node["file"], "src/pricing.rs");
    assert_eq!(
        node["qualified_name"],
        "src/pricing.rs::compute_grand_total"
    );

    let p = preview_rename(&cg, &node, "calculate_total_cents").await;
    assert_eq!(p["success"], true, "payload: {p}");
    assert_eq!(p["dry_run"], true, "default must be a dry run: {p}");
    assert_eq!(
        p["message"], "dry run. Nothing written; preview only (rename previewed)",
        "payload: {p}"
    );
    assert_eq!(p["symbol"], "src/pricing.rs::compute_grand_total", "{p}");
    assert_eq!(p["old_name"], "compute_grand_total");
    assert_eq!(p["new_name"], "calculate_total_cents");
    assert_eq!(
        p["preview_digest"], p["expected_state"],
        "the accepted preview must echo the exact candidate-state CAS digest: {p}"
    );
    assert_eq!(
        p["files"],
        json!([{ "file": "src/pricing.rs", "replaced_count": 2 }]),
        "{p}"
    );
    assert_eq!(p["reference_count"], 1, "{p}");
    assert_eq!(
        p["dispositions"],
        json!({ "changed": 2, "unchanged": 0, "skipped": 0, "blocked": 0 }),
        "{p}"
    );
    assert_eq!(
        visible_sites(&p),
        json!([
            {
                "kind": "declaration",
                "disposition": "changed",
                "file": "src/pricing.rs",
                "line": 8,
                "expected_bytes": "compute_grand_total",
                "replacement_bytes": "calculate_total_cents",
                "reason": "exact graph-bound occurrence"
            },
            {
                "kind": "resolved_call",
                "disposition": "changed",
                "file": "src/pricing.rs",
                "line": 17,
                "expected_bytes": "compute_grand_total",
                "replacement_bytes": "calculate_total_cents",
                "reason": "exact graph-bound occurrence"
            }
        ]),
        "{p}"
    );
    assert_eq!(
        p["impact"],
        json!({
            "callers": ["src/pricing.rs::tally"],
            "reexports": [],
            "affected_files": ["src/pricing.rs"],
            "affected_tests": []
        }),
        "{p}"
    );
    assert_eq!(p["diff"], PRICING_DIFF, "diff: {}", p["diff"]);
    assert_eq!(visible_hazards(&p), json!([]), "{p}");

    assert_workspace_unchanged(project);
}

#[tokio::test]
async fn test_rename_symbol_apply_rewrites_declaration_and_callers() {
    let dir = test_temp_dir();
    let project_root = dir.path().join("project");
    let project = project_root.as_path();
    rename_fixture(project).await;
    let cg = init_test_project(project).await;

    let node = preview_node(&cg, "compute_grand_total").await;
    let preview = preview_rename(&cg, &node, "calculate_total_cents").await;
    let args = accepted_apply_args(
        &node,
        "calculate_total_cents",
        &preview,
        "rename.apply-and-replay",
    );
    let p = call_json(&cg, "tracedecay_rename_symbol", args.clone()).await;
    assert_eq!(p["success"], true, "payload: {p}");
    assert_eq!(p["replayed"], false, "payload: {p}");
    assert_eq!(p["message"], "rename applied", "payload: {p}");
    assert_eq!(p["old_name"], "compute_grand_total");
    assert_eq!(p["new_name"], "calculate_total_cents");
    assert_eq!(
        p["files"],
        json!([{ "file": "src/pricing.rs", "replaced_count": 2 }]),
        "{p}"
    );

    assert_eq!(
        fs::read_to_string(project.join("src/pricing.rs")).unwrap(),
        PRICING_AFTER
    );
    assert_eq!(
        fs::read_to_string(project.join("src/nested/orders.rs")).unwrap(),
        ORDERS_BEFORE
    );

    // An exact idempotent replay returns the durable receipt without attempting
    // to reinterpret the now-retired node identity.
    let p2 = call_json(&cg, "tracedecay_rename_symbol", args).await;
    assert_eq!(p2["success"], true, "idempotent replay: {p2}");
    assert_eq!(p2["replayed"], true, "idempotent replay: {p2}");
    assert_eq!(p2["failed"], false, "idempotent replay: {p2}");
    assert_eq!(
        p2["message"], "source edit completed; detailed edit output was not retained",
        "{p2}"
    );
    assert_eq!(
        p2["effect"]["payload"]["operation"], "use-case.application.source-edit.rename-symbol",
        "{p2}"
    );
    assert_eq!(
        p2["effect"]["payload"]["files"],
        json!(["src/pricing.rs"]),
        "{p2}"
    );
    assert_eq!(p2["effect"]["payload"]["change_count"], 2, "{p2}");
    assert_eq!(p2["effect"]["payload"]["finding_count"], 0, "{p2}");
    assert_eq!(
        p2["effect"]["payload"]["durable_metadata_only"], true,
        "{p2}"
    );
    assert_eq!(p2["effect"]["payload"]["success"], true, "{p2}");
    assert_eq!(
        p2["effect"]["execution"]["termination"], "partial",
        "a replay reports the stored partial receipt: {p2}"
    );
    assert_eq!(p2["effect"]["receipt"]["outcome"], "partial", "{p2}");
    assert_eq!(
        fs::read_to_string(project.join("src/pricing.rs")).unwrap(),
        PRICING_AFTER,
        "replay must not rewrite the applied source"
    );
}

/// A reference link the code-source sanitizer redacts (from the anyhow README),
/// so capture seals different bytes than the file holds on disk.
const REDACTED_NOTES: &str =
    "[RFC 2504]: https://github.com/rust-lang/rfcs/blob/master/text/2504-fix-error.md\n";

#[tokio::test]
async fn test_rename_symbol_is_not_blocked_by_an_unrelated_redacted_file() {
    let dir = test_temp_dir();
    let project_root = dir.path().join("project");
    let project = project_root.as_path();
    rename_fixture(project).await;
    fs::write(project.join("NOTES.md"), REDACTED_NOTES).unwrap();
    let cg = init_test_project(project).await;

    let node = preview_node(&cg, "compute_grand_total").await;
    let preview = preview_rename(&cg, &node, "calculate_total_cents").await;
    assert_eq!(visible_hazards(&preview), json!([]), "{preview}");
    let applied = call_json(
        &cg,
        "tracedecay_rename_symbol",
        accepted_apply_args(
            &node,
            "calculate_total_cents",
            &preview,
            "rename.redacted-neighbour",
        ),
    )
    .await;
    assert_eq!(applied["success"], true, "payload: {applied}");
    assert_eq!(applied["message"], "rename applied", "payload: {applied}");
    assert_eq!(
        fs::read_to_string(project.join("src/pricing.rs")).unwrap(),
        PRICING_AFTER
    );
    assert_eq!(
        fs::read_to_string(project.join("NOTES.md")).unwrap(),
        REDACTED_NOTES
    );
}

#[tokio::test]
async fn test_rename_symbol_stale_tree_refuses_before_writing() {
    let dir = test_temp_dir();
    let project_root = dir.path().join("project");
    let project = project_root.as_path();
    rename_fixture(project).await;
    let cg = init_test_project(project).await;

    let node = preview_node(&cg, "compute_grand_total").await;
    let preview = preview_rename(&cg, &node, "calculate_total_cents").await;

    // The tree moves after the preview: someone hand-renames the declaration
    // (no reindex). The bound evidence no longer matches the live source, so
    // the apply must refuse rather than rewrite whatever is there now.
    let moved = fs::read_to_string(project.join("src/pricing.rs"))
        .unwrap()
        .replace(
            "pub fn compute_grand_total",
            "pub fn compute_grand_total_v2",
        );
    fs::write(project.join("src/pricing.rs"), &moved).unwrap();
    let before_orders = fs::read_to_string(project.join("src/nested/orders.rs")).unwrap();

    let args = accepted_apply_args(
        &node,
        "calculate_total_cents",
        &preview,
        "rename.stale-tree",
    );
    let p = call_json(&cg, "tracedecay_rename_symbol", args).await;
    assert_eq!(p["success"], false, "stale evidence must refuse: {p}");
    assert_eq!(
        p["message"], BLOCKED_MESSAGE,
        "stale evidence must refuse: {p}"
    );
    assert_eq!(
        visible_hazards(&p),
        json!([
            {
                "kind": "stale_evidence",
                "blocking": true,
                "message": "src/pricing.rs no longer matches the admitted graph generation"
            },
            {
                "kind": "stale_evidence",
                "blocking": true,
                "message": "target graph evidence no longer resolves in src/pricing.rs"
            },
            {
                "kind": "stale_evidence",
                "blocking": true,
                "message": "target graph evidence no longer resolves in src/pricing.rs"
            },
            {
                "kind": "ambiguous_symbol",
                "blocking": true,
                "message": "unresolved code spelling may bind this symbol"
            },
            {
                "kind": "stale_evidence",
                "blocking": true,
                "message": "rename apply requires the exact accepted preview identity, plan, repository, and graph revisions"
            }
        ]),
        "{p}"
    );
    assert_eq!(
        visible_sites(&p),
        json!([
            {
                "kind": "unresolved_text",
                "disposition": "blocked",
                "file": "src/pricing.rs",
                "line": 17,
                "expected_bytes": "compute_grand_total",
                "replacement_bytes": "compute_grand_total",
                "reason": "unresolved code spelling may bind this symbol"
            }
        ]),
        "{p}"
    );
    assert_eq!(
        p["effect"]["execution"]["termination"], "failed",
        "source drift must terminate before the effect: {p}"
    );
    assert_eq!(
        p["effect"]["receipt"]["outcome"], "failed",
        "source drift must retain a failed durable receipt: {p}"
    );
    assert_eq!(
        p["effect"]["payload"]["success"], false,
        "source drift must retain the denied operation outcome: {p}"
    );

    // Nothing was written: the moved tree is exactly as the human left it.
    assert_eq!(
        fs::read_to_string(project.join("src/pricing.rs")).unwrap(),
        moved
    );
    assert_eq!(
        fs::read_to_string(project.join("src/nested/orders.rs")).unwrap(),
        before_orders
    );
}

#[tokio::test]
async fn test_rename_symbol_denies_invalid_and_colliding_names() {
    let dir = test_temp_dir();
    let project_root = dir.path().join("project");
    let project = project_root.as_path();
    rename_fixture(project).await;
    let cg = init_test_project(project).await;

    let node = preview_node(&cg, "compute_grand_total").await;

    // A denied preview has no acceptance to apply.
    let invalid = rename_args(&node, "not an identifier");
    let p = call_json(&cg, "tracedecay_rename_symbol", invalid).await;
    assert_eq!(p["success"], false, "invalid name must be denied: {p}");
    assert_eq!(p["dry_run"], true, "{p}");
    assert_eq!(p["new_name"], "not an identifier");
    assert_eq!(
        p["message"], "rename requires valid old and new identifiers",
        "{p}"
    );
    assert_eq!(
        visible_hazards(&p),
        json!([{
            "kind": "invalid_identifier",
            "blocking": true,
            "message": "rename requires valid old and new identifiers"
        }]),
        "{p}"
    );

    // Identical to the old name.
    let same = rename_args(&node, "compute_grand_total");
    let p = call_json(&cg, "tracedecay_rename_symbol", same).await;
    assert_eq!(p["success"], false, "same-name rename must be denied: {p}");
    assert_eq!(
        p["message"], "new name is identical to the bound old name",
        "{p}"
    );
    assert_eq!(
        visible_hazards(&p),
        json!([{
            "kind": "invalid_identifier",
            "blocking": true,
            "message": "new name is identical to the bound old name"
        }]),
        "{p}"
    );

    // Rust has no scope analysis yet, so an existing spelling is one labelled
    // limitation instead of three independently asserted semantic hazards.
    let collision_message = "src/pricing.rs:16: `tally` already occurs and scope analysis is not implemented for this language, so collision, shadowing, and changed resolution cannot be ruled out";
    let collision = rename_args(&node, "tally");
    let p = call_json(&cg, "tracedecay_rename_symbol", collision).await;
    assert_eq!(p["success"], false, "collision must be denied: {p}");
    assert_eq!(p["message"], BLOCKED_MESSAGE, "{p}");
    assert_eq!(p["new_name"], "tally");
    assert_eq!(
        visible_hazards(&p),
        json!([{
            "kind": "unsupported_syntax",
            "blocking": true,
            "message": collision_message
        }]),
        "{p}"
    );

    assert_workspace_unchanged(project);
}

#[tokio::test]
async fn test_rename_symbol_blocks_unresolved_cross_module_spelling() {
    let dir = test_temp_dir();
    let project_root = dir.path().join("project");
    let project = project_root.as_path();
    rename_fixture(project).await;
    fs::write(project.join("src/nested/orders.rs"), ORDERS_CROSS_MODULE).unwrap();
    let cg = init_test_project(project).await;

    let node = preview_node(&cg, "compute_grand_total").await;
    let payload = call_json(
        &cg,
        "tracedecay_rename_symbol",
        rename_args(&node, "calculate_total_cents"),
    )
    .await;

    assert_eq!(payload["success"], false, "unresolved spelling: {payload}");
    assert_eq!(payload["dry_run"], true, "{payload}");
    assert_eq!(payload["message"], BLOCKED_MESSAGE, "{payload}");
    assert_eq!(payload["reference_count"], 2, "{payload}");
    assert_eq!(
        payload["files"],
        json!([
            { "file": "src/nested/orders.rs", "replaced_count": 1 },
            { "file": "src/pricing.rs", "replaced_count": 2 }
        ]),
        "{payload}"
    );
    assert_eq!(
        payload["dispositions"],
        json!({ "changed": 3, "unchanged": 0, "skipped": 0, "blocked": 1 }),
        "{payload}"
    );
    assert_eq!(
        payload["impact"],
        json!({
            "callers": ["src/nested/orders.rs::order_total", "src/pricing.rs::tally"],
            "reexports": [],
            "affected_files": ["src/nested/orders.rs", "src/pricing.rs"],
            "affected_tests": []
        }),
        "{payload}"
    );
    assert_eq!(
        visible_sites(&payload),
        json!([
            {
                "kind": "unresolved_text",
                "disposition": "blocked",
                "file": "src/nested/orders.rs",
                "line": 2,
                "expected_bytes": "compute_grand_total",
                "replacement_bytes": "compute_grand_total",
                "reason": "unresolved code spelling may bind this symbol"
            },
            {
                "kind": "resolved_call",
                "disposition": "changed",
                "file": "src/nested/orders.rs",
                "line": 5,
                "expected_bytes": "compute_grand_total",
                "replacement_bytes": "calculate_total_cents",
                "reason": "exact graph-bound occurrence"
            },
            {
                "kind": "declaration",
                "disposition": "changed",
                "file": "src/pricing.rs",
                "line": 8,
                "expected_bytes": "compute_grand_total",
                "replacement_bytes": "calculate_total_cents",
                "reason": "exact graph-bound occurrence"
            },
            {
                "kind": "resolved_call",
                "disposition": "changed",
                "file": "src/pricing.rs",
                "line": 17,
                "expected_bytes": "compute_grand_total",
                "replacement_bytes": "calculate_total_cents",
                "reason": "exact graph-bound occurrence"
            }
        ]),
        "{payload}"
    );
    assert_eq!(
        visible_hazards(&payload),
        json!([
            {
                "kind": "ambiguous_symbol",
                "blocking": true,
                "message": "unresolved code spelling may bind this symbol"
            }
        ]),
        "{payload}"
    );
    assert_eq!(
        fs::read_to_string(project.join("src/pricing.rs")).unwrap(),
        PRICING_BEFORE
    );
    assert_eq!(
        fs::read_to_string(project.join("src/nested/orders.rs")).unwrap(),
        ORDERS_CROSS_MODULE
    );
}

/// Publication failure: a read-only parent prevents the atomic publish and the
/// workspace remains byte-identical to its preimage.
#[cfg(unix)]
#[tokio::test]
async fn test_rename_symbol_publication_failure_preserves_preimage() {
    use std::os::unix::fs::PermissionsExt;

    let dir = test_temp_dir();
    let project_root = dir.path().join("project");
    let project = project_root.as_path();
    rename_fixture(project).await;
    let cg = init_test_project(project).await;

    let node = preview_node(&cg, "compute_grand_total").await;
    let preview = preview_rename(&cg, &node, "calculate_total_cents").await;

    // `src/` read-only blocks the temp-file publish of `src/pricing.rs`.
    // The guard restores write permission even if the tool call panics, so
    // the temp directory can still be removed.
    let src_dir = project.join("src");
    let writable = fs::metadata(&src_dir).unwrap().permissions();
    fs::set_permissions(&src_dir, fs::Permissions::from_mode(0o555)).unwrap();
    let _restore = RestoreWrite {
        path: src_dir,
        permissions: writable,
    };

    let args = accepted_apply_args(
        &node,
        "calculate_total_cents",
        &preview,
        "rename.publication-failure",
    );
    // Publication refusal is a typed tool result, not a successful rename.
    let p = call_json(&cg, "tracedecay_rename_symbol", args).await;
    assert_eq!(p["success"], false, "payload: {p}");

    assert_eq!(
        fs::read_to_string(project.join("src/pricing.rs")).unwrap(),
        PRICING_BEFORE,
        "declaration file must be untouched"
    );
    assert_eq!(
        fs::read_to_string(project.join("src/nested/orders.rs")).unwrap(),
        ORDERS_BEFORE,
        "published caller must be rolled back to its preimage"
    );
}

#[cfg(unix)]
struct RestoreWrite {
    path: std::path::PathBuf,
    permissions: fs::Permissions,
}

#[cfg(unix)]
impl Drop for RestoreWrite {
    fn drop(&mut self) {
        fs::set_permissions(&self.path, self.permissions.clone()).unwrap();
    }
}

async fn typescript_rename_payload(source: &str, new_name: &str) -> Value {
    let dir = test_temp_dir();
    let project_root = dir.path().join("project");
    fs::create_dir_all(project_root.join("src")).unwrap();
    fs::write(project_root.join("src/index.ts"), source).unwrap();
    let cg = init_test_project(project_root.as_path()).await;
    let node = preview_node(&cg, "oldName").await;
    call_json(
        &cg,
        "tracedecay_rename_symbol",
        rename_args(&node, new_name),
    )
    .await
}

#[tokio::test]
async fn test_rename_symbol_ignores_same_spelling_in_an_unrelated_scope() {
    let payload = typescript_rename_payload(
        "export function oldName() {}\nexport function unrelated() {\n  const newName = 1;\n  return newName;\n}\n",
        "newName",
    )
    .await;
    assert_eq!(payload["success"], true, "{payload}");
    assert_eq!(visible_hazards(&payload), json!([]), "{payload}");
}

#[tokio::test]
async fn test_rename_symbol_blocks_scope_proven_capture_with_its_own_category() {
    let payload = typescript_rename_payload(
        "export function oldName() { return 1; }\nexport function caller() {\n  const newName = 2;\n  return oldName() + newName;\n}\n",
        "newName",
    )
    .await;
    assert_eq!(payload["success"], false, "{payload}");
    let hazards = visible_hazards(&payload);
    let hazards = hazards.as_array().unwrap();
    assert_eq!(hazards.len(), 1, "{payload}");
    assert_eq!(hazards[0]["kind"], "shadowing", "{payload}");
    assert_eq!(hazards[0]["blocking"], true, "{payload}");
    assert!(
        hazards[0]["message"]
            .as_str()
            .unwrap()
            .starts_with("src/index.ts:4:"),
        "{payload}"
    );
}
