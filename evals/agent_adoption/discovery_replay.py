#!/usr/bin/env python3
"""Replay declared first calls against an installed standalone MCP catalog."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile

from grade import load_scenarios

HERE = Path(__file__).resolve().parent


def catalog_by_name(tools):
    indexed = {tool["name"]: tool for tool in tools}
    if len(indexed) != len(tools):
        raise ValueError("Duplicate MCP tool names")
    return indexed


def required_options(schema):
    """Top-level required fields, including each advertised union alternative."""
    return [
        sorted(set(schema.get("required", ())) | set(branch.get("required", ())))
        for branch in schema.get("anyOf", [{}])
    ]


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
                for name in names if name in supported and "inputSchema" not in shown.get(name, {})
            },
        }
    return report


def capture_catalog(app, root, env, *options):
    messages = [
        {"id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-11-25", "capabilities": {},
            "clientInfo": {"name": "discovery-replay", "version": "1"},
        }},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/list"},
    ]
    result = subprocess.run(
        [app, root, "--mcp", *options], env=env, cwd=root,
        input="".join(json.dumps({"jsonrpc": "2.0", **message}) + "\n" for message in messages).encode(),
        capture_output=True, check=True, timeout=30,
    )
    frames = {}
    for line in result.stdout.splitlines():
        frame = json.loads(line)
        if frame.get("jsonrpc") != "2.0" or frame.get("id") not in (1, 2) or frame["id"] in frames:
            raise ValueError(f"Unexpected MCP response: {frame}")
        frames[frame["id"]] = (frame["result"], len(line))
    initialization, _ = frames[1]
    listing, size = frames[2]
    tools = listing["tools"]
    if not tools or listing.get("nextCursor") or any(not tool.get("inputSchema") for tool in tools):
        raise ValueError("Expected one page of MCP tools with input schemas")
    return {"server_info": initialization["serverInfo"], "list_response_bytes": size, "tools": tools}


def main():
    from run import environment, fixture, install

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--standalone-package", type=Path, required=True)
    parser.add_argument("--out", type=Path, help="Write JSON to this path instead of standard output")
    parser.add_argument("--filter", action="append", default=[], metavar="TOOL",
                        help="Model a client that keeps only these default tools. Repeat for multiple tools.")
    args = parser.parse_args()
    scenarios = load_scenarios(HERE / "scenarios")
    with tempfile.TemporaryDirectory(prefix="td-discovery-") as scratch:
        workspace = Path(scratch).resolve()
        env = environment(workspace / "home")
        app = install(args.standalone_package.resolve(), workspace / "install", env, stdout=sys.stderr)
        root = workspace / "project"
        fixture(root, "main")
        cli = subprocess.check_output([app, "--list-operations"], env=env, cwd=root, timeout=30)
        captures = {
            "default": capture_catalog(app, root, env),
            "history": capture_catalog(app, root, env, "--history", workspace / "history.sqlite"),
        }

    default = captures["default"]["tools"]
    unknown = set(args.filter) - catalog_by_name(default).keys()
    if unknown:
        parser.error("Filter names must be in the default catalog: " + ", ".join(sorted(unknown)))
    variants = {name: replay(scenarios, cap["tools"], cap["tools"]) for name, cap in captures.items()}
    variants["client_deferred"] = replay(scenarios, default, [{"name": tool["name"]} for tool in default])
    if args.filter:
        variants["client_filtered"] = replay(scenarios, default, [tool for tool in default if tool["name"] in args.filter])
    output = json.dumps({
        "cli_discovery_bytes": len(cli.rstrip(b"\r\n")),
        "cli_discovery": json.loads(cli),
        "mcp_catalogs": captures,
        "variants": variants,
    }, indent=2) + "\n"
    if args.out:
        args.out.write_text(output, encoding="utf-8")
    else:
        sys.stdout.write(output)
    for name, variant in variants.items():
        routed = list(variant["routed"].values())
        allow = sum(bool(row["allow_unlisted"]) for row in routed)
        reject = sum(bool(row["reject_unlisted"]) for row in routed)
        full = sum(bool(row["full_schema_visible"]) for row in routed)
        print(f"{name}: {allow}/{len(routed)} reachable allowing unlisted names, "
              f"{reject}/{len(routed)} rejecting them, {full}/{len(routed)} with a full schema, "
              f"{variant['tool_array_bytes']} tool array bytes", file=sys.stderr)
    print(f"{len(variants['default']['zero_call'])} zero-call fixtures.", file=sys.stderr)


if __name__ == "__main__":
    main()
