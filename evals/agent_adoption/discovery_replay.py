#!/usr/bin/env python3
"""Offline first-call replay of the advertised tool lists, no model, no tokens spent.

For every active scenario this replays what a host would see before its first
tool call under each list variant, and reports whether an acceptable
TraceDecay first route is callable, whether its full input schema is visible,
and which required arguments the visible entry leaves out. It also measures
the bytes (and, with `tiktoken` installed, the o200k_base tokens) of each list.

Variants (see `VARIANTS`):
  full       `serve --full-tool-list`; the host keeps every schema loaded.
  stubbed    `serve`; always-loaded tools keep schemas, the rest are stubs.
  deferred   `serve --full-tool-list`; the host loads only always-loaded
             schemas and finds the rest by exact name (Claude Code, Codex).
  refreshed  stubbed, and the host re-lists after `list_changed`.
  frozen     stubbed, and the host never re-lists.
  filtered:<profile>  `serve --catalog-profile=<profile>`.
Each variant is replayed for hosts that allow calls to unlisted names and for
hosts that reject them.

Capture mode starts `tracedecay serve` against an indexed fixture (run it under
`scripts/with-isolated-tracedecay-daemon.sh`), saves every listing to
`--out`, and probes each stubbed first route by exact name: a call with no
arguments must be refused before any effect, the refusal must carry the full
schema until the host re-lists, the first call must announce `list_changed`,
and the next list must carry the schema. The fixture worktree must be
unchanged afterwards. Replay mode reads saved listings, so token counts can be
computed on a machine that has `tiktoken`.

This measures discoverability and dispatch only. It does not measure which
route a model picks, retries a model makes, task quality, or billed input.

  discovery_replay.py capture --binary BIN --checkout DIR --out DIR [--code-server CMD]
  discovery_replay.py replay --listings DIR [--json OUT]
"""
from __future__ import annotations

import argparse
import json
import os
import selectors
import shlex
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Iterable, Optional

HERE = Path(__file__).resolve().parent
SCENARIOS = HERE / "scenarios"
ALWAYS_LOAD_META = "anthropic/alwaysLoad"
LIST_CHANGED = "notifications/tools/list_changed"
FILTER_PROFILES = ("compact", "host-limited")
PROTOCOL_VERSION = "2025-06-18"

VARIANTS = ("full", "stubbed", "deferred", "refreshed", "frozen") + tuple(
    f"filtered:{profile}" for profile in FILTER_PROFILES
)
POLICIES = ("allow-unlisted", "reject-unlisted")


# --------------------------------------------------------------------------- #
# Scenario fixtures
# --------------------------------------------------------------------------- #
def load_scenarios(directory: Path = SCENARIOS) -> tuple[list[dict], list[dict]]:
    """Active scenarios with first routes, and active zero-call scenarios."""
    routed, zero_call = [], []
    for path in sorted(directory.glob("*.json")):
        scenario = json.loads(path.read_text(encoding="utf-8"))
        if scenario.get("status") != "active":
            continue
        if scenario.get("expected_tools", {}).get("required_first"):
            routed.append(scenario)
        elif scenario.get("max_tracedecay_calls") == 0:
            zero_call.append(scenario)
    return routed, zero_call


def first_routes(scenario: dict) -> list[str]:
    """The scenario's acceptable TraceDecay first routes; native tools are the host's."""
    return [name for name in scenario["expected_tools"]["required_first"]
            if name.startswith("tracedecay_")]


# --------------------------------------------------------------------------- #
# Listing analysis
# --------------------------------------------------------------------------- #
def always_loaded(tool: dict) -> bool:
    return (tool.get("_meta") or {}).get(ALWAYS_LOAD_META) is True


def required_arguments(tool: Optional[dict]) -> list[str]:
    schema = (tool or {}).get("inputSchema") or {}
    return list(schema.get("required") or [])


def declared_arguments(tool: Optional[dict]) -> set[str]:
    schema = (tool or {}).get("inputSchema") or {}
    return set((schema.get("properties") or {}).keys())


def schema_visible(shown: Optional[dict], full_by_name: dict[str, dict]) -> bool:
    """Whether the host sees the route's complete input schema."""
    if not shown or shown["name"] not in full_by_name:
        return False
    return shown.get("inputSchema") == full_by_name[shown["name"]].get("inputSchema")


def o200k_tokens(text: str) -> Optional[int]:
    """Exact o200k_base count, or None when tiktoken is unavailable. Never estimated."""
    try:
        import tiktoken  # type: ignore
    except ImportError:
        return None
    return len(tiktoken.get_encoding("o200k_base").encode(text, disallowed_special=()))


def visible_tools(variant: str, listings: dict[str, list[dict]]) -> list[dict]:
    """What the host holds in context before the first call."""
    if variant == "full":
        return listings["full"]
    if variant == "deferred":
        # The host keeps always-loaded definitions and only the other names.
        return [tool if always_loaded(tool) else {"name": tool["name"]}
                for tool in listings["full"]]
    if variant in ("stubbed", "refreshed", "frozen"):
        return listings["stubbed"]
    if variant.startswith("filtered:"):
        return listings[variant]
    raise ValueError(f"unknown variant {variant}")


def replay(scenarios: list[dict], listings: dict[str, list[dict]],
           code_tools: list[dict]) -> dict[str, Any]:
    """Per variant and host policy: coverage, schema visibility and missing arguments."""
    full_by_name = {tool["name"]: tool for tool in listings["full"]}
    full_by_name.update({tool["name"]: tool for tool in code_tools})
    callable_names = set(full_by_name)
    results: dict[str, Any] = {}
    for variant in VARIANTS:
        if variant.startswith("filtered:") and variant not in listings:
            continue
        listed = visible_tools(variant, listings)
        by_name = {tool["name"]: tool for tool in listed + code_tools}
        text = json.dumps(listed, separators=(",", ":"), ensure_ascii=False)
        summary: dict[str, Any] = {
            "tools_listed": len(listed),
            "full_schemas": sum(1 for tool in listed if schema_visible(tool, full_by_name)),
            "bytes": len(text.encode("utf-8")),
            "o200k_tokens": o200k_tokens(text),
        }
        for policy in POLICIES:
            covered, complete, uncovered = 0, 0, []
            missing_arguments: dict[str, list[str]] = {}
            for scenario in scenarios:
                reachable = [route for route in first_routes(scenario)
                             if route in by_name
                             or (policy == "allow-unlisted" and route in callable_names)]
                if not reachable:
                    uncovered.append(scenario["id"])
                    continue
                covered += 1
                if any(schema_visible(by_name.get(route), full_by_name) for route in reachable):
                    complete += 1
                    continue
                missing_arguments[scenario["id"]] = min(
                    ([argument for argument in required_arguments(full_by_name[route])
                      if argument not in declared_arguments(by_name.get(route))]
                     for route in reachable),
                    key=len,
                )
            summary[policy] = {
                "covered": covered,
                "fixtures": len(scenarios),
                "uncovered": uncovered,
                "complete_schema_at_first_call": complete,
                "missing_required_arguments": missing_arguments,
            }
        results[variant] = summary
    return results


# --------------------------------------------------------------------------- #
# Live capture
# --------------------------------------------------------------------------- #
class McpSession:
    """Newline-delimited JSON-RPC client for one stdio MCP server."""

    def __init__(self, argv: list[str], cwd: Path, env: dict[str, str]) -> None:
        self.stderr = tempfile.TemporaryFile(mode="w+", encoding="utf-8")
        self.process = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=self.stderr,
                                        text=True, encoding="utf-8")
        self.next_id = 0

    def request(self, method: str, params: Optional[dict] = None,
                timeout: float = 120.0) -> tuple[dict, list[dict], float]:
        """Send one request; return its response, notifications seen, and elapsed ms."""
        self.next_id += 1
        message = {"jsonrpc": "2.0", "id": self.next_id, "method": method}
        if params is not None:
            message["params"] = params
        started = time.monotonic()
        self._send(message)
        notifications = []
        while True:
            if time.monotonic() - started > timeout:
                raise TimeoutError(f"{method} did not answer within {timeout}s")
            line = self.process.stdout.readline()
            if not line:
                self.stderr.seek(0)
                raise RuntimeError(f"server exited during {method}: {self.stderr.read()[-2000:]}")
            frame = json.loads(line)
            if frame.get("id") == self.next_id and "method" not in frame:
                # A list_changed announced with the reply may follow it.
                notifications.extend(self._drain())
                return frame, notifications, (time.monotonic() - started) * 1000
            if "method" in frame and "id" not in frame:
                notifications.append(frame)

    def _drain(self) -> list[dict]:
        frames = []
        selector = selectors.DefaultSelector()
        selector.register(self.process.stdout, selectors.EVENT_READ)
        while selector.select(timeout=0.3):
            line = self.process.stdout.readline()
            if not line:
                break
            frame = json.loads(line)
            if "method" in frame and "id" not in frame:
                frames.append(frame)
        selector.close()
        return frames

    def _send(self, message: dict) -> None:
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()

    def initialize(self) -> dict:
        response, _, _ = self.request("initialize", {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "discovery-replay", "version": "1"},
        })
        self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})
        return response.get("result") or {}

    def tools(self) -> list[dict]:
        tools, cursor = [], None
        while True:
            response, _, _ = self.request("tools/list", {"cursor": cursor} if cursor else {})
            result = response["result"]
            tools.extend(result["tools"])
            cursor = result.get("nextCursor")
            if not cursor:
                return tools

    def close(self) -> None:
        self.process.stdin.close()
        try:
            self.process.wait(timeout=30)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()


def probe_stubs(session: McpSession, routes: Iterable[str]) -> dict[str, dict]:
    """Call each stubbed route by exact name with no arguments, twice, then re-list."""
    probes = {}
    for route in routes:
        first, notes, elapsed = session.request("tools/call", {"name": route, "arguments": {}})
        second, notes_again, _ = session.request("tools/call", {"name": route, "arguments": {}})
        probes[route] = {
            "first": call_outcome(first, route),
            "elapsed_ms": round(elapsed, 1),
            # A notification can trail its reply, so count across both calls.
            "list_changed_count": sum(n.get("method") == LIST_CHANGED
                                      for n in notes + notes_again),
            "frozen_retry": call_outcome(second, route),
        }
    relisted = {tool["name"]: tool for tool in session.tools()}
    for route, probe in probes.items():
        probe["relisted_with_schema"] = bool(declared_arguments(relisted.get(route)))
        after, _, _ = session.request("tools/call", {"name": route, "arguments": {}})
        probe["after_relist"] = call_outcome(after, route)
    return probes


def call_outcome(frame: dict, route: str) -> str:
    marker = f"Full input schema for {route}:"
    if "error" in frame:
        return "refused-with-schema" if marker in frame["error"].get("message", "") \
            else "refused"
    result = frame.get("result") or {}
    texts = [block.get("text", "") for block in result.get("content") or []]
    if result.get("isError"):
        return "refused-with-schema" if any(marker in text for text in texts) else "refused"
    return "succeeded"


def git_status(checkout: Path) -> str:
    return subprocess.run(["git", "status", "--porcelain", "--untracked-files=all"],
                          cwd=checkout, check=True, capture_output=True, text=True).stdout


def capture(args: argparse.Namespace) -> int:
    checkout = Path(args.checkout).resolve()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    serve = [args.binary, "serve", "--path", str(checkout)]
    sessions = {
        "full": serve + ["--full-tool-list"],
        "stubbed": serve,
        **{f"filtered:{profile}": serve + [f"--catalog-profile={profile}"]
           for profile in FILTER_PROFILES},
    }
    listings, instructions = {}, {}
    for variant, argv in sessions.items():
        session = McpSession(argv, checkout, env)
        try:
            instructions[variant] = session.initialize().get("instructions", "")
            listings[variant] = session.tools()
        finally:
            session.close()
    code_tools: list[dict] = []
    if args.code_server:
        session = McpSession(shlex.split(args.code_server) + [str(checkout), "--mcp"],
                             Path(args.code_server_cwd or checkout), env)
        try:
            session.initialize()
            code_tools = session.tools()
        finally:
            session.close()

    routed, _ = load_scenarios()
    stubbed = {tool["name"]: tool for tool in listings["stubbed"]}
    routes = sorted({route for scenario in routed for route in first_routes(scenario)
                     if route in stubbed and not declared_arguments(stubbed[route])})
    before = git_status(checkout)
    session = McpSession(sessions["stubbed"], checkout, env)
    try:
        session.initialize()
        session.tools()
        probes = probe_stubs(session, routes)
    finally:
        session.close()
    after = git_status(checkout)

    (out / "listings.json").write_text(json.dumps({
        "binary_version": subprocess.run([args.binary, "--version"], capture_output=True,
                                         text=True).stdout.strip(),
        "listings": listings,
        "instructions": instructions,
        "code_tools": code_tools,
        "probes": probes,
        "worktree_unchanged": before == after,
    }, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"captured {len(listings)} listings and {len(probes)} stub probes to {out}")
    return 0 if before == after else 1


# --------------------------------------------------------------------------- #
# Report
# --------------------------------------------------------------------------- #
def report(capture_record: dict) -> dict[str, Any]:
    routed, zero_call = load_scenarios()
    results = replay(routed, capture_record["listings"], capture_record.get("code_tools", []))
    instructions = capture_record.get("instructions", {})
    return {
        "binary_version": capture_record.get("binary_version"),
        "routed_fixtures": len(routed),
        "zero_call_fixtures": [scenario["id"] for scenario in zero_call],
        "instructions_o200k_tokens": {variant: o200k_tokens(text)
                                      for variant, text in instructions.items()},
        "variants": results,
        "probes": capture_record.get("probes", {}),
        "read_only": {tool["name"]: (tool.get("annotations") or {}).get("readOnlyHint") is True
                      for tool in capture_record["listings"]["full"]},
        "worktree_unchanged": capture_record.get("worktree_unchanged"),
    }


def render(summary: dict[str, Any]) -> str:
    lines = [f"binary: {summary['binary_version']}",
             f"fixtures: {summary['routed_fixtures']} routed, "
             f"{len(summary['zero_call_fixtures'])} zero-call",
             "",
             "variant              listed  bytes    o200k   covered(allow/reject)  complete-args"]
    for variant, row in summary["variants"].items():
        allow, reject = row["allow-unlisted"], row["reject-unlisted"]
        tokens = "-" if row["o200k_tokens"] is None else str(row["o200k_tokens"])
        lines.append(f"{variant:<20} {row['tools_listed']:>6}  {row['bytes']:>7}  {tokens:>6}   "
                     f"{allow['covered']:>3}/{allow['fixtures']} {reject['covered']:>3}/"
                     f"{reject['fixtures']}            {allow['complete_schema_at_first_call']:>3}")
    probes = summary["probes"]
    if probes:
        refused = sum(1 for p in probes.values() if p["first"] != "succeeded")
        with_schema = sum(1 for p in probes.values() if p["first"] == "refused-with-schema")
        frozen = sum(1 for p in probes.values() if p["frozen_retry"] in
                     ("refused-with-schema", "succeeded"))
        relisted = sum(1 for p in probes.values() if p["relisted_with_schema"])
        writes = sorted(route for route, p in probes.items() if p["first"] == "succeeded"
                        and not summary["read_only"].get(route))
        announced = sum(1 for p in probes.values() if p["list_changed_count"] == 1)
        lines += ["",
                  f"stub probes: {len(probes)} routes; refused empty call {refused}, "
                  f"refusal carried schema {with_schema}, announced list_changed once "
                  f"{announced}, frozen retry kept schema {frozen}, re-list carried schema "
                  f"{relisted}; non-read-only routes that ran on an empty call: {writes}; "
                  f"worktree unchanged: {summary['worktree_unchanged']}"]
    return "\n".join(lines)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    capture_parser = commands.add_parser("capture")
    capture_parser.add_argument("--binary", required=True)
    capture_parser.add_argument("--checkout", required=True)
    capture_parser.add_argument("--out", required=True)
    capture_parser.add_argument("--code-server",
                                help="Effect MCP command before '<checkout> --mcp'")
    capture_parser.add_argument("--code-server-cwd", help="working directory for --code-server")
    replay_parser = commands.add_parser("replay")
    replay_parser.add_argument("--listings", required=True)
    replay_parser.add_argument("--json")
    args = parser.parse_args(argv)
    if args.command == "capture":
        return capture(args)
    record = json.loads((Path(args.listings) / "listings.json").read_text(encoding="utf-8"))
    summary = report(record)
    print(render(summary))
    if args.json:
        Path(args.json).write_text(json.dumps(summary, indent=1), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
