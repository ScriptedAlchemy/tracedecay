#!/usr/bin/env python3
"""Compare native tools with the installed TraceDecay MCP server on the same tasks."""

import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time

import grade
import pr_review_fixture


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent / "scripts/lib"))
from portable_process import dies_with_this_process, stop_owned_process


def selected_scenarios(host, ids):
    selected = []
    for path in sorted((HERE / "scenarios").glob("*.json")):
        source = path.read_bytes()
        scenario = json.loads(source)
        if scenario.get("surface") != "standalone" or host not in scenario["hosts"]:
            continue
        if not ids or scenario["id"] in ids:
            if grade.lint_prompt(scenario["prompt"]):
                raise ValueError(f"Non-neutral prompt in {scenario['id']}")
            selected.append((scenario, hashlib.sha256(source).hexdigest()))
    missing = set(ids) - {scenario["id"] for scenario, _ in selected}
    if missing:
        raise ValueError(f"No installed MCP scenario for {host}: {', '.join(sorted(missing))}")
    if not selected:
        raise ValueError(f"No installed MCP scenarios for {host}")
    return selected


def environment(home):
    home.mkdir()
    return {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "CODEX_HOME": str(home / ".codex"),
        "CLAUDE_CONFIG_DIR": str(home / ".claude"),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        "npm_config_cache": str(home / ".npm"),
    }


def install(package, consumer, env, *, stdout=None):
    subprocess.run(
        ["npm", "install", "--prefix", consumer, "--offline", "--engine-strict",
         "--ignore-scripts", "--no-audit", "--no-fund", package],
        env=env, check=True, timeout=120, stdout=stdout,
    )
    app = consumer / "node_modules/.bin/tracedecay"
    subprocess.run([app, "--list-operations"], env=env, check=True, timeout=30, stdout=subprocess.DEVNULL)
    return app


def fixture(project, name):
    if name == "pr-review":
        return pr_review_fixture.build(project)["head"]
    if name != "main":
        raise ValueError(f"Unknown installed MCP fixture: {name}")
    shutil.copytree(HERE / "fixture", project)
    git = pr_review_fixture.git
    git(project, "init", "-q", "--initial-branch=main", "--template=")
    git(project, "add", ".")
    git(project, "commit", "-qm", "Add the order placement fixture")
    return git(project, "rev-parse", "HEAD")


def host_command(args, scenario, condition, app, root, workspace):
    # The same answers that the shipped registrations ask for.
    mcp = {"command": str(app), "args": [str(root), "--mcp"], "env": {"TRACEDECAY_MCP_ANSWERS": "text"}}
    if args.host == "claude":
        config = workspace / "mcp.json"
        servers = {"tracedecay": mcp} if condition == "bare" else {}
        config.write_text(json.dumps({"mcpServers": servers}), encoding="utf-8")
        allowed = "Read,Write,Edit,Glob,Grep,Bash"
        if condition == "bare":
            allowed += ",mcp__tracedecay__*"
        return [
            "claude", "-p", scenario["prompt"], "--model", args.model,
            "--output-format", "stream-json", "--verbose", "--no-session-persistence",
            "--setting-sources", "user", "--permission-mode", "dontAsk",
            "--allowedTools", allowed, "--strict-mcp-config", "--mcp-config", str(config),
        ]

    sandbox = "workspace-write" if scenario["outcome"]["kind"] == "effect" else "read-only"
    command = [
        "codex", "-a", "never", "-s", sandbox, "exec", scenario["prompt"],
        "--json", "--ephemeral", "--ignore-rules", "-m", args.model, "-C", str(root),
    ]
    if condition == "bare":
        for key, value in mcp.items():
            command += ["-c", f"mcp_servers.tracedecay.{key}={json.dumps(value)}"]
    return command


def run_case(args, app, package_sha, scenario, scenario_sha, condition, rep):
    with tempfile.TemporaryDirectory(prefix="td-adoption-case-") as scratch:
        workspace = Path(scratch).resolve()
        root = workspace / "project"
        env = environment(workspace / "home")
        head = fixture(root, scenario["fixture"])
        command = host_command(args, scenario, condition, app, root, workspace)
        if not args.live:
            print(json.dumps({"case": scenario["id"], "condition": condition, "command": command}))
            return 0
        names = ("CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
                 "ANTHROPIC_BASE_URL") if args.host == "claude" else ("CODEX_API_KEY",)
        env.update({name: os.environ[name] for name in names if name in os.environ})
        base = args.out / f'{scenario["id"]}__{args.host}__{args.model}__{condition}__r{rep}'
        start = time.monotonic_ns()
        with (
            Path(f"{base}.stdout.jsonl").open("w", encoding="utf-8") as stdout,
            Path(f"{base}.stderr.log").open("w", encoding="utf-8") as stderr,
        ):
            process = subprocess.Popen(
                command, cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr,
                start_new_session=True, preexec_fn=dies_with_this_process(),
            )
            try:
                status = process.wait(timeout=args.timeout)
            except subprocess.TimeoutExpired:
                status = 124
            finally:
                stop_owned_process(process, grace_seconds=5)
        if scenario["outcome"]["kind"] == "effect":
            effects = {
                path.relative_to(root).as_posix(): path.read_text(encoding="utf-8")
                for path in sorted((root / "src").rglob("*.rs"))
                if path.is_file() and not path.is_symlink()
            }
            Path(f"{base}.effects.json").write_text(json.dumps(effects), encoding="utf-8")
        meta = {
            "scenario_id": scenario["id"], "scenario_sha256": scenario_sha,
            "host": args.host, "model": args.model, "rep": rep,
            "fixture": scenario["fixture"], "fixture_commit": head,
            "standalone_package_sha256": package_sha, "channel_condition": condition,
            "exit_code": status, "timed_out": status == 124,
            "duration_ms": (time.monotonic_ns() - start) // 1_000_000,
        }
        Path(f"{base}.meta.json").write_text(json.dumps(meta), encoding="utf-8")
        return status


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", choices=grade.KNOWN_HOSTS, default="claude")
    parser.add_argument("--model")
    parser.add_argument("--scenario", action="append", default=[])
    parser.add_argument("--standalone-package", type=Path)
    parser.add_argument("--out", type=Path, help="New directory for live run evidence")
    parser.add_argument("--reps", type=int, default=1)
    parser.add_argument("--timeout", type=int, default=240)
    parser.add_argument("--live", action="store_true", help="Run agents and incur model usage")
    parser.add_argument("--list", action="store_true", help="List the scenarios for the selected host")
    args = parser.parse_args()
    try:
        scenarios = selected_scenarios(args.host, args.scenario)
    except ValueError as error:
        parser.error(str(error))
    if args.list:
        print("\n".join(scenario["id"] for scenario, _ in scenarios))
        return 0
    if os.name != "posix":
        parser.error("The installed MCP eval runner requires Linux or macOS")
    if not args.model or not args.standalone_package:
        parser.error("--model and --standalone-package are required")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", args.model) or "__" in args.model:
        parser.error("--model must be valid as a transcript filename component")
    if args.live and (args.out is None or shutil.which(args.host) is None):
        parser.error(f"Live runs require --out and the {args.host} CLI on PATH")
    if args.reps < 1 or args.timeout < 1:
        parser.error("--reps and --timeout must be positive")
    package = args.standalone_package.resolve(strict=True)
    with package.open("rb") as archive:
        package_sha = hashlib.file_digest(archive, "sha256").hexdigest()
    if args.live:
        args.out.mkdir(mode=0o700)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    failures = False
    with tempfile.TemporaryDirectory(prefix="td-adoption-install-") as scratch:
        workspace = Path(scratch).resolve()
        env = environment(workspace / "home")
        app = install(package, workspace / "consumer", env)
        for scenario, digest in scenarios:
            for rep in range(1, args.reps + 1):
                for condition in ("native", "bare"):
                    status = run_case(args, app, package_sha, scenario, digest, condition, rep)
                    if status in (130, 143):
                        return status
                    failures |= status != 0
    if args.live:
        status = subprocess.run(
            [sys.executable, str(HERE / "grade.py"), "--run-dir", args.out,
             "--scenarios", HERE / "scenarios"],
        ).returncode
        return status or int(failures)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
