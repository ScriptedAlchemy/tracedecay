#!/usr/bin/env python3
"""Replay declared first calls against an installed standalone MCP catalog."""

import argparse
import hashlib
import json
from pathlib import Path
import selectors
import subprocess
import sys
import tempfile
import time

from grade import load_scenarios
from standalone_first_calls import (
    DECISION_NOTE, DECISIONS, FIRST_CALLS, GRAPH, HISTORY, MESSAGE, NO_ROUTE, SESSION, SOURCE, SUMMARY,
    missing_evidence,
)

HERE = Path(__file__).resolve().parent


def catalog_by_name(tools):
    indexed = {tool["name"]: tool for tool in tools}
    if len(indexed) != len(tools):
        raise ValueError("Duplicate MCP tool names")
    return indexed


def required_options(schema, operation=None):
    """Required fields of each request shape, or only of the shapes that one operation accepts."""
    required = set(schema.get("required", ()))
    operations = schema.get("properties", {}).get("operation")
    if operations is None:
        return [sorted(required)]
    # The catalog describes each operation as `name: required, fields [optional, fields] or another shape`.
    _, _, listed = operations["description"].partition(" in brackets. ")
    shapes = {}
    for entry in listed.removesuffix(".").split("; "):
        name, _, fields = entry.partition(": ")
        shapes[name] = [sorted(required | set(filter(None, shape.partition("[")[0].strip().split(", "))))
                        for shape in fields.split(" or ")]
    if list(shapes) != operations["enum"]:
        raise ValueError(f"The catalog does not describe the fields of each operation: {operations}")
    if operation and operation not in shapes:
        raise ValueError(f"The catalog does not offer the operation {operation}")
    return shapes[operation] if operation else [option for options in shapes.values() for option in options]


def replay(scenarios, catalog, visible):
    supported = catalog_by_name(catalog)
    shown = catalog_by_name(visible)
    report = {
        "tools": len(visible),
        "tool_array_bytes": len(json.dumps(visible, ensure_ascii=False, separators=(",", ":")).encode("utf-8")),
        "zero_call": [],
        "no_first_route_expectation": [],
        "routed": {},
    }
    for case_id, case in sorted(scenarios.items()):
        if case["status"] != "active":
            continue
        if case.get("max_tracedecay_calls") == 0:
            report["zero_call"].append(case_id)
            continue
        names = [name for name in case.get("expected_tools", {}).get("required_first", ())
                 if name.startswith("tracedecay_")]
        if not names:
            report["no_first_route_expectation"].append(case_id)
            continue
        report["routed"][case_id] = {
            "allow_unlisted": [name for name in names if name in supported],
            "reject_unlisted": [name for name in names if name in supported and name in shown],
            "full_schema_visible": [
                name for name in names if name in supported
                and shown.get(name, {}).get("inputSchema") == supported[name]["inputSchema"]
            ],
            "unavailable": [name for name in names if name not in supported],
            "required_field_options_without_schema": {
                name: required_options(supported[name]["inputSchema"])
                for name in names if name in supported and shown.get(name, {}).get("inputSchema") != supported[name]["inputSchema"]
            },
        }
    return report


class Mcp:
    def __init__(self, app, root, env, history=None):
        self.command = [app, root, "--mcp", *(["--history", history] if history else [])]
        self.root = root
        self.env = env
        self.next_id = 0
        self.pending = bytearray()

    def __enter__(self):
        self.process = subprocess.Popen(self.command, env=self.env, cwd=self.root,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.process.stdout, selectors.EVENT_READ)
        return self

    def __exit__(self, exc_type, exc, tb):
        self.selector.close()
        try:
            self.process.stdin.close()
            status = self.process.wait(timeout=10)
            if exc_type is None and status != 0:
                raise RuntimeError(f"MCP server exited with status {status}")
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
            if exc_type is None:
                raise
        finally:
            self.process.stdout.close()

    def send(self, message):
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", **message}).encode() + b"\n")

    def request(self, method, **params):
        self.next_id += 1
        started = time.monotonic()
        self.send({"id": self.next_id, "method": method, "params": params})
        while (newline := self.pending.find(b"\n")) < 0:
            remaining = 30 - (time.monotonic() - started)
            if remaining <= 0 or not self.selector.select(remaining):
                raise TimeoutError(f"MCP {method} timed out")
            chunk = self.process.stdout.read(65536)
            if not chunk:
                raise ValueError(f"MCP closed before answering {method}")
            self.pending.extend(chunk)
        frame = json.loads(self.pending[:newline])
        del self.pending[:newline + 1]
        if frame.get("jsonrpc") != "2.0" or frame.get("id") != self.next_id or "result" not in frame:
            raise ValueError(f"Unexpected MCP {method} response: {frame}")
        return frame["result"], newline, round((time.monotonic() - started) * 1000, 3)

    def listing(self):
        listing, size, elapsed = self.request("tools/list")
        tools = listing["tools"]
        if not tools or listing.get("nextCursor") or any(not tool.get("inputSchema") for tool in tools):
            raise ValueError("Expected one page of MCP tools with input schemas")
        catalog_by_name(tools)
        return {"list_response_bytes": size, "elapsed_ms": elapsed, "tools": tools}

    def initialize(self):
        result, _, _ = self.request("initialize", protocolVersion="2025-11-25", capabilities={},
                                    clientInfo={"name": "discovery-replay", "version": "2"})
        self.send({"method": "notifications/initialized"})
        return result["serverInfo"]

    def call(self, name, arguments):
        response, size, elapsed = self.request("tools/call", name=name, arguments=arguments)
        payload = response["structuredContent"]
        if json.loads(response["content"][0]["text"]) != payload:
            raise ValueError(f"MCP {name} returned inconsistent result content")
        return response["isError"], payload, {"response_bytes": size, "elapsed_ms": elapsed}


def seed_history(app, root, env, history):
    def submit(request):
        return json.loads(subprocess.check_output([app, root, "--history", history, "--conversation"],
                                                  env=env, cwd=root, input=json.dumps(request).encode(), timeout=30))

    subprocess.run([app, root, "src/pricing.rs", "compute_total", "--history", history,
                    "--remember", DECISION_NOTE], env=env, cwd=root, check=True, capture_output=True, timeout=30)
    grant = submit({**SESSION, "operation": "capture-grant"})
    recorded = submit({**SESSION, "operation": "record", "runId": "first", "revision": None,
                       "cursor": grant["cursor"], "consentRevision": grant["consentRevision"],
                       "messages": [{"id": "question", "role": "user", "text": MESSAGE}]})
    published = submit({**SESSION, "operation": "publish", "runId": "first",
                        "revision": recorded["revision"], "summary": SUMMARY})
    return published["revision"]


def present_catalogs(default, history, refreshed, filters):
    return {
        "default": (default, default),
        "full": (history, history),
        "client_stubbed": (history, [{**tool, "inputSchema": {"type": "object"}} for tool in history]),
        "client_deferred": (history, [{"name": tool["name"]} for tool in history]),
        "client_refreshed": (history, refreshed),
        "client_frozen": (history, default),
        "client_filtered": (history, [tool for tool in refreshed if tool["name"] in filters]),
    }


def active_cases(scenarios):
    active = {case_id: case for case_id, case in scenarios.items() if case["status"] == "active"}
    targeted = {case_id for case_id, case in active.items()
                if case.get("expected_tools", {}).get("required_first") and case.get("max_tracedecay_calls") != 0}
    declared = FIRST_CALLS.keys() | NO_ROUTE.keys()
    unresolved = (FIRST_CALLS.keys() & NO_ROUTE.keys()) | (targeted ^ declared)
    if unresolved:
        raise ValueError(f"Review first-call coverage for {sorted(unresolved)}")
    return active


def capture_calls(mcp, cases, catalog, *, history=False):
    known = catalog_by_name(catalog)
    results = {}
    for case_id in cases:
        name, arguments, evidence_field, expected = FIRST_CALLS[case_id]
        if name not in known:
            if not history and name == DECISIONS:
                continue
            raise ValueError(f"{case_id} requires {name}, absent from tools/list")
        failed, payload, receipt = mcp.call(name, arguments)
        missing = missing_evidence(case_id, payload)
        results[case_id] = {
            "state": "refused" if failed else "unexpected-evidence" if missing else "verified",
            "evidence_field": evidence_field, "expected_evidence": expected, "attempts": 1,
            "missing_evidence": missing, "reason": payload.get("reason"), **receipt,
        }
    return results


def current_replay(active, supported, visible, calls):
    catalog = catalog_by_name(supported)
    shown = catalog_by_name(visible)
    rows = {}
    for case_id, case in active.items():
        if case.get("max_tracedecay_calls") == 0:
            rows[case_id] = {"state": "zero-call", "calls": 0}
        elif case_id in NO_ROUTE:
            rows[case_id] = {"state": "no-equivalent-first-call", "detail": NO_ROUTE[case_id]}
        elif case_id not in FIRST_CALLS:
            rows[case_id] = {"state": "specialist-routing", "agent": case["expected_agent"]}
        else:
            name, arguments, _, _ = FIRST_CALLS[case_id]
            full_schema = name in catalog and shown.get(name, {}).get("inputSchema") == catalog[name]["inputSchema"]
            rows[case_id] = {
                "state": "available" if name in catalog else "unavailable", "tool": name, "arguments": arguments,
                "allow_unlisted": name in catalog, "reject_unlisted": name in shown,
                "listed_only_dispatch": "call" if name in shown else "reject-before-send",
                "full_schema_visible": full_schema, "canonical_call": calls.get(case_id),
            }
            if name in catalog and not full_schema:
                schema = catalog[name]["inputSchema"]
                rows[case_id]["required_fields_without_full_schema"] = required_options(
                    schema, arguments.get("operation"))
    return rows


def controls(mcp, revision):
    recall = {**SESSION, "operation": "recall", "target": "messages", "query": "discount cap"}
    checks = {
        "retired_hermes_name": ("lcm_grep", recall, "unknown-tool"),
        "retired_prefixed_name": ("tracedecay_lcm_grep", recall, "unknown-tool"),
        "retired_ranking": (HISTORY, {**recall, "sort": "relevance"}, "invalid-input"),
        "retired_time_bound": (HISTORY, {**recall, "time_from": "2026-12-01T00:00:00Z"}, "invalid-input"),
        "missing_symbol": (GRAPH, {"operation": "callers"}, "invalid-input"),
        "unknown_argument": (HISTORY, {**recall, "history": "elsewhere.sqlite"}, "invalid-input"),
        "history_write": (HISTORY, {**SESSION, "operation": "capture-grant"}, "invalid-input"),
        "other_session": (HISTORY, {**recall, "sessionId": "other"}, "unavailable"),
        "other_checkout": (SOURCE, {"symbol": {"name": "x", "filePath": "../src/lib.rs"}},
                           "invalid-input"),
    }
    report = {}
    for label, (name, arguments, reason) in checks.items():
        failed, payload, receipt = mcp.call(name, arguments)
        if not failed or payload.get("reason") != reason:
            raise ValueError(f"Expected {label} to return {reason}, received {payload}")
        report[label] = {"reason": reason, **receipt}

    failed, hits, receipt = mcp.call(HISTORY, recall)
    if failed or not any(hit.get("revision") == revision and "text" not in hit for hit in hits.get("hits", ())):
        raise ValueError("History recall did not return a citation without message text")
    report["history_recall_messages"] = receipt
    failed, summaries, receipt = mcp.call(HISTORY, {**SESSION, "operation": "recall", "query": "discount cap"})
    if failed or not any(hit.get("text") == SUMMARY for hit in summaries.get("hits", ())):
        raise ValueError("Default history recall did not return the published summary")
    report["history_recall_summary"] = receipt

    citation = next(hit for hit in hits["hits"] if hit["revision"] == revision)["sources"][0]
    expand = {**SESSION, "operation": "expand", "runId": citation["runId"], "revision": citation["revision"]}
    failed, page, receipt = mcp.call(HISTORY, {**expand, "budget": 16})
    if failed or page.get("nextOffset") is None or page.get("nextTextOffset") is None:
        raise ValueError("History expansion did not return the next page position")
    report["history_expand_first_page"] = receipt
    failed, following, receipt = mcp.call(HISTORY, {**expand, "budget": 100, "offset": page["nextOffset"],
                                                    "textOffset": page["nextTextOffset"]})
    if failed or "".join(item["text"] for item in page["sources"] + following["sources"]) != MESSAGE:
        raise ValueError("History expansion did not return the cited fixture text")
    report["history_expand_continued"] = receipt
    case_id = "trace_callers_compute_total"
    name, arguments, _, _ = FIRST_CALLS[case_id]
    failed, repaired, receipt = mcp.call(name, arguments)
    if failed or missing_evidence(case_id, repaired):
        raise ValueError("Corrected caller request did not reach place_order")
    report["missing_symbol_retry"] = {"retries": 1, **receipt}
    return report


def main():
    from run import environment, fixture, install

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--standalone-package", type=Path, required=True)
    parser.add_argument("--out", type=Path, help="Write JSON to this path instead of standard output")
    parser.add_argument("--filter", action="append", metavar="TOOL",
                        help="Keep one tool in the filtered client catalog. Repeat for multiple tools.")
    args = parser.parse_args()
    scenarios = load_scenarios(HERE / "scenarios")
    active = active_cases(scenarios)
    package = args.standalone_package.resolve(strict=True)
    with package.open("rb") as archive:
        digest = hashlib.file_digest(archive, "sha256").hexdigest()
    with tempfile.TemporaryDirectory(prefix="td-discovery-") as scratch:
        workspace = Path(scratch).resolve()
        env = environment(workspace / "home")
        app = install(package, workspace / "install", env, stdout=sys.stderr)
        root = workspace / "project"
        head = fixture(root, "main")
        review = workspace / "review"
        review_head = fixture(review, "pr-review")
        history_path = workspace / "history.sqlite"
        revision = seed_history(app, root, env, history_path)
        cli = subprocess.check_output([app, "--list-operations"], env=env, cwd=root, timeout=30)
        help_text = subprocess.check_output([app, "--help"], env=env, cwd=root, timeout=30).decode()
        if any(row["usage"] not in help_text for row in json.loads(cli)["operations"]):
            raise ValueError("CLI help omits an operation advertised by --list-operations")
        main_cases = [case_id for case_id in FIRST_CALLS if active[case_id]["fixture"] == "main"]
        review_cases = [case_id for case_id in FIRST_CALLS if active[case_id]["fixture"] == "pr-review"]
        if set(main_cases + review_cases) != FIRST_CALLS.keys():
            raise ValueError("A first call refers to an unsupported fixture")
        with Mcp(app, root, env) as mcp:
            server_info = mcp.initialize()
            default_capture = mcp.listing()
            default = default_capture["tools"]
            plain_calls = capture_calls(mcp, main_cases, default)
            if mcp.listing()["tools"] != default:
                raise ValueError("Default MCP catalog changed within the session")
        with Mcp(app, root, env, history_path) as mcp:
            if mcp.initialize() != server_info:
                raise ValueError("MCP server identity changed when configured with history")
            history_capture = mcp.listing()
            history = history_capture["tools"]
            history_calls = capture_calls(mcp, main_cases, history, history=True)
            observed_controls = controls(mcp, revision)
            refresh_capture = mcp.listing()
            if refresh_capture["tools"] != history:
                raise ValueError("MCP history catalog changed within the session")
        with Mcp(app, review, env) as mcp:
            mcp.initialize()
            review_catalog = mcp.listing()["tools"]
            if review_catalog != default:
                raise ValueError("MCP code catalog changed with the fixture checkout")
            review_calls = capture_calls(mcp, review_cases, review_catalog)
            plain_calls.update(review_calls)
            history_calls.update(review_calls)

    filters = args.filter or [GRAPH]
    unknown = set(filters) - catalog_by_name(history).keys()
    if unknown:
        parser.error("Unknown MCP tool names: " + ", ".join(sorted(unknown)))
    variants = {}
    for name, (supported, visible) in present_catalogs(default, history, refresh_capture["tools"], filters).items():
        variant = replay(scenarios, supported, visible)
        calls = plain_calls if name == "default" else history_calls
        variant["current_first_calls"] = current_replay(active, supported, visible, calls)
        variants[name] = variant
    output = json.dumps({
        "package_sha256": digest, "fixture_commits": {"main": head, "pr-review": review_head},
        "cli_discovery_bytes": len(cli.rstrip(b"\n")), "cli_discovery": json.loads(cli),
        "server_info": server_info, "mcp_catalogs": {"default": default_capture, "history": history_capture,
                                                   "history_refresh": refresh_capture},
        "validation_controls": observed_controls, "variants": variants,
    }, indent=2) + "\n"
    if args.out:
        args.out.write_text(output, encoding="utf-8")
    else:
        sys.stdout.write(output)
    for name, variant in variants.items():
        rows = variant["current_first_calls"].values()
        verified = [row for row in rows if (row.get("canonical_call") or {}).get("state") == "verified"]
        listed = sum(row["reject_unlisted"] for row in verified)
        full = sum(row["full_schema_visible"] for row in verified)
        failures = sum(row.get("canonical_call") is not None for row in rows) - len(verified)
        print(f"{name}: {len(verified)} verified requests, {listed} listed, {full} with full schema, "
              f"{failures} failed requests, {variant['tool_array_bytes']} tool array bytes", file=sys.stderr)
    print(f"{len(variants['default']['zero_call'])} zero-call fixtures.", file=sys.stderr)
    return int(any(result["state"] != "verified" for result in (*plain_calls.values(), *history_calls.values())))


if __name__ == "__main__":
    raise SystemExit(main())
