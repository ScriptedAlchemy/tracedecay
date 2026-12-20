#!/usr/bin/env python3
"""Count actual Linux file-open syscalls while driving the shipped daemon.

Runs the existing hot-path benchmark under strace, then exercises native
transcript import, response handles, a cold daemon restore, and a bounded
maintenance observation. Uses a disposable clone and private HOME/profile.
No build, timing gate, endpoint-security latency model, or source scanning.
"""

from __future__ import annotations

import argparse
import ast
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("audit_hot_paths", ROOT / "scripts" / "bench-hot-paths.py")
assert SPEC is not None and SPEC.loader is not None
BENCH = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = BENCH
SPEC.loader.exec_module(BENCH)

OPEN_CALLS = {"open", "openat", "openat2", "creat"}
FORK_CALLS = {"clone", "clone3", "fork", "vfork"}
EXEC_CALLS = {"execve", "execveat"}
TRACE_CALLS = sorted(OPEN_CALLS | FORK_CALLS | EXEC_CALLS)
SOURCE_BODY_PADDING_CHARS = 32 * 1024
PADDING_LINES = 16
REQUIRED_PHASES = (
    "cli_startup", "daemon_start", "initial_publication_and_verification",
    "memory_after_index", "warm_graph_reads", "memory_after_requests",
    "predecessor_graph_preflight", "successor_publication_and_verification", "memory_after_edit_reconcile",
    "transcript_import", "transcript_unchanged_scan", "response_handle_publish",
    "response_handle_retrieve", "daemon_stop_before_restore", "cold_restore_and_reseat",
    "transcript_restart_scan", "maintenance_and_storage_report", "shutdown",
)
LINE = re.compile(r"^(\d+)\.(\d+) (.*)$")
COMPLETE = re.compile(r"^(\w+)\((.*)\)\s+=\s+(-?\d+)(.*)$")
RESUMED = re.compile(r"^<\.\.\. (\w+) resumed>(.*)$")
QUOTED = re.compile(r'"(?:\\.|[^"\\])*"')


class AuditError(Exception):
    pass


@dataclass(frozen=True)
class Event:
    pid: int
    at_ns: int
    call: str
    args: str
    result: int
    tail: str


def arguments(value: str) -> list[str]:
    """Split strace arguments without splitting strings or nested structs."""
    output, current = [], []
    depth = 0
    quoted = escaped = False
    for char in value:
        if quoted:
            current.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
        elif char == '"':
            quoted = True
            current.append(char)
        elif char in "([{<":
            depth += 1
            current.append(char)
        elif char in ")]}>":
            depth -= 1
            current.append(char)
        elif char == "," and depth == 0:
            output.append("".join(current).strip())
            current = []
        else:
            current.append(char)
    if quoted or depth != 0:
        raise AuditError(f"unbalanced strace arguments: {value[:200]}")
    output.append("".join(current).strip())
    return output


def quoted_string(value: str) -> str:
    if not QUOTED.fullmatch(value):
        raise AuditError(f"truncated or undecodable strace string: {value[:200]}")
    decoded = ast.literal_eval(value)
    if not isinstance(decoded, str):
        raise AuditError("strace string did not decode as text")
    return decoded


def events(path: Path):
    pid = int(path.name.rsplit(".", 1)[1])
    pending = None
    with path.open(encoding="utf-8", errors="strict") as handle:
        for number, line in enumerate(handle, 1):
            match = LINE.fullmatch(line.rstrip("\n"))
            if match is None:
                raise AuditError(f"{path.name}:{number}: missing absolute timestamp")
            at_ns = int(match[1]) * 1_000_000_000 + int(match[2].ljust(9, "0")[:9])
            body = match[3]
            if body.startswith(("--- ", "+++ ")):
                continue
            if body.endswith("<unfinished ...>"):
                if pending is not None:
                    raise AuditError(f"{path.name}:{number}: overlapping unfinished calls")
                pending = (at_ns, body.removesuffix("<unfinished ...>").rstrip())
                continue
            resumed = RESUMED.fullmatch(body)
            if resumed:
                if pending is None or not pending[1].startswith(resumed[1] + "("):
                    raise AuditError(f"{path.name}:{number}: unmatched resumed call")
                at_ns, prefix = pending
                body = prefix + resumed[2]
                pending = None
            completed = COMPLETE.fullmatch(body)
            if completed is None:
                # A killed task can leave an uncompleted syscall. Never turn
                # that into a successful zero-count audit.
                raise AuditError(f"{path.name}:{number}: undecodable call: {body[:200]}")
            yield Event(pid, at_ns, completed[1], completed[2], int(completed[3]), completed[4])
    if pending is not None:
        raise AuditError(f"{path.name}: unfinished syscall at end of trace")


def process_roles(trace: list[Event], binary: str):
    parents: dict[int, int] = {}
    executions: dict[int, list[tuple[int, str]]] = {}
    for event in trace:
        if event.call in FORK_CALLS and event.result > 0:
            if event.result in parents and parents[event.result] != event.pid:
                raise AuditError(f"ambiguous process ancestry for {event.result}")
            parents[event.result] = event.pid
        if event.call in EXEC_CALLS and event.result == 0:
            args = arguments(event.args)
            index = 0 if event.call == "execve" else 1
            executable = quoted_string(args[index])
            argv = [quoted_string(token) for token in QUOTED.findall(args[index + 1])]
            role = "external"
            if executable == binary:
                role = "daemon" if argv[1:3] == ["daemon", "run"] else "client"
            executions.setdefault(event.pid, []).append((event.at_ns, role))
    for history in executions.values():
        history.sort()

    def role_at(pid: int, at_ns: int) -> str:
        visited = set()
        while pid not in visited:
            visited.add(pid)
            eligible = [role for stamp, role in executions.get(pid, []) if stamp <= at_ns]
            if eligible:
                return eligible[-1]
            if pid not in parents:
                return "external"
            pid = parents[pid]
        raise AuditError("cycle in traced process ancestry")

    return role_at


def opened_path(event: Event) -> tuple[str, str]:
    args = arguments(event.args)
    index = 0 if event.call in {"open", "creat"} else 1
    requested = quoted_string(args[index])
    flags = args[index + 1] if event.call != "creat" else "O_CREAT|O_WRONLY|O_TRUNC"
    resolved = re.match(r"<([^>]*)>", event.tail)
    if event.result >= 0 and resolved:
        return resolved[1].removesuffix(" (deleted)"), flags
    if requested.startswith("/"):
        return requested, flags
    if index == 1:
        directory = re.search(r"<([^>]*)>", args[0])
        if directory:
            return str(Path(directory[1]) / requested), flags
    return "unresolved:" + requested, flags


def family(path: str, flags: str, roots: dict[str, str]) -> str:
    name = Path(path).name
    if path == roots["repo"] or path.startswith(roots["repo"] + "/"):
        return "git" if "/.git/" in path or path.endswith("/.git") else "source"
    if name.startswith("etilqs_"):
        return "sqlite_temp"
    if "O_TMPFILE" in flags:
        return "anonymous_temp"
    if path == roots["profile"] or path.startswith(roots["profile"] + "/"):
        if "/response-handles/" in path or path.endswith("/response-handles"):
            return "response_handle_file"
        if name.startswith("segment-") and name.endswith(".json"):
            return "sealed_source_payload"
        if name.startswith("text-artifact-") and name.endswith(".bin"):
            return "text_artifact"
        # Native generations use database_path.with_extension("sealed"),
        # e.g. tracedecay.sealed/<generation>/generation.grafeo.
        if any(part.endswith(".sealed") for part in Path(path).parts):
            return "sealed_graph_payload" if name.endswith(".grafeo") else "sealed_graph_control"
        if name.endswith((".db", ".db-wal", ".db-shm", ".db-journal",
                          ".sqlite", ".sqlite-wal", ".sqlite-shm", ".sqlite-journal")):
            return "sqlite_database"
        if name.endswith(".grafeo"):
            return "live_graph"
        return "profile_control"
    if "/.codex/" in path or "/.claude/" in path or "/agent-transcripts/" in path:
        return "provider_transcript" if name.endswith(".jsonl") else "provider_metadata"
    if path.startswith("/proc/") or path.startswith("/sys/"):
        return "process_metadata"
    if path.startswith("unresolved:"):
        return "unresolved_path"
    return "runtime_other"

def summarize(raw: Path, phases: list[dict], roots: dict[str, str], binary: str) -> dict:
    files = sorted(raw.glob("trace.*"))
    if not files:
        raise AuditError("strace produced no trace files")
    trace = [event for path in files for event in events(path)]
    role_at = process_roles(trace, binary)
    groups = {}
    counted = 0
    for event in trace:
        if event.call not in OPEN_CALLS:
            continue
        role = role_at(event.pid, event.at_ns)
        if role == "external":
            continue
        path, flags = opened_path(event)
        phase = next((row["name"] for row in phases
                      if row["start_ns"] <= event.at_ns < row["end_ns"]), "between_phases")
        key = (phase, role, family(path, flags, roots))
        group = groups.setdefault(key, {"attempts": 0, "successes": 0, "failures": 0,
                                       "directories": 0, "write_attempts": 0, "paths": {}})
        group["attempts"] += 1
        group["successes" if event.result >= 0 else "failures"] += 1
        group["directories"] += int("O_DIRECTORY" in flags)
        group["write_attempts"] += int(any(flag in flags for flag in
                                         ("O_WRONLY", "O_RDWR", "O_CREAT", "O_TMPFILE")))
        group["paths"][path] = group["paths"].get(path, 0) + 1
        counted += 1
    if not counted or not any(key[1] == "daemon" for key in groups):
        raise AuditError("no daemon file opens were attributable to the selected binary")
    rows = []
    for (phase, role, category), group in sorted(groups.items()):
        paths = group.pop("paths")
        normalized = {}
        for path, count in paths.items():
            for label, root in sorted(roots.items(), key=lambda item: -len(item[1])):
                if path == root or path.startswith(root + "/"):
                    path = "$" + label.upper() + path[len(root):]
                    break
            normalized[path] = count
        rows.append({"phase": phase, "role": role, "family": category, **group,
                     "unique_paths": len(paths),
                     "paths": dict(sorted(normalized.items()))})
    return {"schema_version": 1, "counted_open_attempts": counted, "rows": rows,
            "phases": phases, "binary": binary,
            "notes": [
                "Counts include successful and failed open/openat/openat2/creat calls.",
                "All native daemon threads are included; CLI calls are reported separately.",
                "Phase intervals include concurrent daemon background activity.",
                "Git/helper/Python subprocess opens are excluded by observed exec ancestry.",
                "Zero observed SQLite TEMP opens do not prove all possible queries avoid spilling.",
                "strace adds overhead; these are file-open observations, not latency benchmarks.",
            ]}


def validate_phases(phases: list[dict]) -> None:
    if [row.get("name") for row in phases] != list(REQUIRED_PHASES):
        raise AuditError("required operation phases are missing, duplicated, or out of order")
    previous_end = 0
    for row in phases:
        start, end = row.get("start_ns"), row.get("end_ns")
        if (type(start) is not int or type(end) is not int or start < previous_end
                or end <= start or row.get("complete") is not True):
            raise AuditError(f"incomplete or invalid phase interval: {row.get('name')}")
        previous_end = end


def sampled_read_gaps(rows: list[dict], samples: int) -> list[str]:
    required = {
        ("cli_startup", "version"), ("cli_startup", "help"),
        ("request", "status"), ("request", "search_symbol"), ("request", "search_identifier"),
        ("request", "grep"), ("request", "callers"), ("request", "context"),
        ("request", "plan_context"),
    }
    groups = {}
    for row in rows:
        if row.get("lane") in {"cli_startup", "request"} and "sample" in row:
            groups.setdefault((row["lane"], row["op"]), []).append(row)
    gaps = []
    for key in sorted(required | groups.keys()):
        observed = groups.get(key, [])
        indices = [row["sample"] for row in observed]
        if (len(indices) != samples or any(type(index) is not int for index in indices)
                or set(indices) != set(range(samples))):
            gaps.append(f"{key[0]}/{key[1]}: missing or duplicate sampled call receipts")
        refused = [row for row in observed if row.get("ok") is not True]
        if refused:
            gaps.append(f"{key[0]}/{key[1]}: {len(refused)} sampled calls did not succeed")
    return gaps


def scheduled_import_receipt(stdout: bytes, project: Path) -> str:
    """Validate the CLI's scheduling acknowledgement, not worker completion."""
    match = re.fullmatch(
        r"session import scheduled \((session-sync\.[0-9a-f]{64})\); "
        r"historical catch-up has remaining work 2 and continues in the background\. "
        r"Check status with: (.+)", stdout.decode("utf-8").strip())
    if match is None:
        raise AuditError("session import omitted its native two-store scheduling receipt")
    key, command = match.groups()
    if shlex.split(command) != [
        "tracedecay", "sessions", "sync-status", "--idempotency-key", key,
        "--project-path", str(project),
    ]:
        raise AuditError("session import resume command names a different key or project")
    return key


def validate_import_journal(value: dict, key: str) -> None:
    """A terminal Partial journal proves scheduling; it never becomes Complete."""
    if (not isinstance(value, dict) or value.get("status") != "complete"
            or value.get("source") != "import_transcripts"
            or value.get("operation_id") != key or value.get("idempotency_key") != key
            or value.get("termination") != "partial" or value.get("failure_codes") != []):
        raise AuditError("session import journal does not prove successful scheduling")
    coverage = value.get("coverage")
    if not isinstance(coverage, list) or len(coverage) != 2:
        raise AuditError("session import journal omitted project/profile scheduling coverage")
    scopes = set()
    for entry in coverage:
        if not isinstance(entry, dict):
            raise AuditError("invalid session import scheduling coverage")
        scope, outcome = entry.get("store_scope"), entry.get("coverage")
        if (scope not in {"project", "profile"} or scope in scopes
                or not isinstance(outcome, dict) or outcome.get("outcome") != "partial"
                or type(outcome.get("deferred_units")) is not int
                or outcome["deferred_units"] != 1):
            raise AuditError("invalid session import scheduling coverage")
        scopes.add(scope)


def structured_result(call) -> dict | None:
    if not call.ok:
        return None
    try:
        envelope = json.loads(call.stdout)
        if not isinstance(envelope, dict) or envelope.get("isError") is True:
            return None
        value = envelope.get("structuredContent")
        return value if isinstance(value, dict) else None
    except (ValueError, TypeError):
        return None


def completed_application_payload(value: dict | None) -> dict | None:
    if not isinstance(value, dict):
        return None
    outcome = value.get("outcome") or {}
    evidence = outcome.get("value") or {}
    if (outcome.get("outcome") != "evidence"
            or (evidence.get("execution") or {}).get("termination") != "completed"):
        return None
    payload = evidence.get("payload")
    return payload if isinstance(payload, dict) else None


def session_projection(value: dict | None) -> dict:
    """LCM's explicit projection state owns completion; outer coverage is unknown."""
    payload = completed_application_payload(value)
    contract = (value or {}).get("contract") or {}
    if (contract.get("schema_id") != "schema.application.retained.lcm-status.result"
            or type(contract.get("schema_revision")) is not int
            or contract["schema_revision"] != 1 or payload is None
            or payload.get("status") != "ok"
            or (payload.get("authority_outcome") or {}).get("state") != "ready"):
        raise AuditError("LCM status did not return its completed admitted projection receipt")
    projection = payload.get("projection")
    if not isinstance(projection, dict):
        raise AuditError("LCM status omitted the native session projection")
    worker, convergence = projection.get("worker"), projection.get("convergence")
    if (not isinstance(worker, dict) or not isinstance(convergence, dict)
            or type(convergence.get("epoch")) is not int or convergence["epoch"] < 0):
        raise AuditError("LCM projection omitted its integer convergence epoch")
    return projection


def converged_projection(projection: dict) -> bool:
    worker, convergence = projection["worker"], projection["convergence"]
    timestamp = convergence.get("converged_at_unix_micros")
    return (projection.get("state") == "current" and projection.get("reason") is None
            and convergence.get("state") == "converged"
            and convergence.get("reason") is None
            and type(timestamp) is int and timestamp > 0
            and type(worker.get("backlog")) is int and worker["backlog"] == 0
            and worker.get("blocker") is None and worker.get("retry_class") is None)


def current_generation(status: dict | None) -> str | None:
    freshness = (status or {}).get("code_index_freshness") or {}
    worktree = freshness.get("worktree") or {}
    serving = worktree.get("code_graph_serving") or {}
    generation = worktree.get("latest_generation_id")
    if (freshness.get("status") == "current"
            and serving.get("state") in {"ready", "warming"}
            and isinstance(generation, str) and generation):
        return generation
    return None


def current_graph_page(value: dict | None, generation: str) -> bool:
    """The shipped callable-code receipt, not the separate primitive page shape."""
    page = completed_application_payload(value)
    contract = (value or {}).get("contract") or {}
    evidence = ((value or {}).get("outcome") or {}).get("value") or {}
    temporal = evidence.get("temporal") or {}
    coverage = evidence.get("coverage") or {}
    cost = (value or {}).get("cost") or {}
    points = (cost.get("point_reads") or {}).get("graph_sealed")
    adjacency = cost.get("adjacency_queries")
    return (
        contract.get("schema_id") == "schema.application.code-query.callees.result"
        and type(contract.get("schema_revision")) is int
        and contract["schema_revision"] == 1
        and page is not None
        and isinstance(page.get("items"), list)
        and page.get("generation") == generation
        and temporal.get("source_generation") == generation
        and temporal.get("freshness") == "current"
        and coverage.get("completeness") == "complete"
        # An empty page is useful only when its native read actually ran.
        and type(points) is int and points > 0
        and type(adjacency) is int and adjacency > 0
    )

def response_fixture_source(target: Path) -> tuple[str, str]:
    """The same semantic edit in both runs also forces real handle publication."""
    symbol = "tracedecay_file_open_audit_response_fixture"
    # Grep skips lines over 4096 bytes and may cap the reply at 20 matches.
    # Each line identifies the fixture and its position within the exact edit.
    marker = "//" if target.suffix == ".rs" else "#"
    chunk = "x" * (SOURCE_BODY_PADDING_CHARS // PADDING_LINES)
    padding = "\n".join(f"    {marker} {symbol}:{n}:{chunk}" for n in range(PADDING_LINES))
    if target.suffix == ".rs":
        body = f"pub fn {symbol}() -> u64 {{\n{padding}\n    7u64\n}}"
    else:
        body = f"def {symbol}():\n{padding}\n    return 7"
    return symbol, "\n" + body + "\n"


def matches_response_fixture(result: dict | None, fixture: dict, node: str) -> bool:
    """Verify every line against one graph node, including the trailing return."""
    if not result or result.get("truncated") is not False:
        return False
    hits = result.get("results")
    if not isinstance(hits, list) or len(hits) != PADDING_LINES + 1:
        return False
    expected = fixture["body"].splitlines()
    for offset, hit in enumerate(hits):
        if (not isinstance(hit, dict) or hit.get("file") != fixture["file"]
                or hit.get("node_id") != node or type(hit.get("line")) is not int
                or hit["line"] != hits[0]["line"] + offset
                or hit.get("text") != expected[offset]):
            return False
    return hits[-1].get("after") == expected[len(hits):]


class AuditRun(BENCH.Run):
    def __init__(self, args, run_dir: Path, revision: str):
        super().__init__(args, run_dir, revision)
        self.phases = []
        self.env.pop("TRACEDECAY_DISABLE_GLOBAL_DB", None)
        home = run_dir / "home"
        # Import visits every supported provider. No ambient relocation may
        # route it to the operator's real transcripts or host configuration.
        self.env.update(
            CODEX_HOME=str(home / ".codex"),
            CLAUDE_CONFIG_DIR=str(home / ".claude"),
            KIMI_CODE_HOME=str(home / ".kimi-code"),
            KIRO_HOME=str(home / ".kiro"),
            PI_CODING_AGENT_DIR=str(home / ".pi" / "agent"),
            VIBE_HOME=str(home / ".vibe"),
            USERPROFILE=str(home),
            XDG_STATE_HOME=str(home / ".local" / "state"),
            XDG_CACHE_HOME=str(home / ".cache"),
            XDG_RUNTIME_DIR=str(home / "run"),
        )
        self.env.pop("DBUS_SESSION_BUS_ADDRESS", None)
        self.env["TMPDIR"] = str(run_dir / "tmp")
        Path(self.env["TMPDIR"]).mkdir()
        self.session_marker = "tracedecayaudittranscript"
        self._phase_file = self.out / "phases.jsonl"
        self.coverage_gaps = []
        self.last_readiness = {}
        self._probe_nodes = {}
        self.response_fixture = None
        self.transcript_scans = {}
        self.last_transcript_call = None
        self._transcript_call_count = 0

    @contextmanager
    def phase(self, name: str):
        start_ns = time.time_ns()
        complete = False
        try:
            yield
            complete = True
        finally:
            row = {"name": name, "start_ns": start_ns, "end_ns": time.time_ns(),
                   "complete": complete}
            self.phases.append(row)
            with self._phase_file.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps(row, sort_keys=True) + "\n")

    def lookup_node(self, symbol: str, generation: str, exact: bool = False) -> str | None:
        call = self.tool("tracedecay_search",
                         {"query": symbol, "limit": 10, "format": "json"})
        value = structured_result(call)
        self.last_readiness["search"] = value or {
            "ok": call.ok, "stderr": call.stderr[-2000:].decode(errors="replace")}
        if value is None or value.get("code_generation") != generation:
            return None
        hits = value.get("results")
        if not isinstance(hits, list):
            return None
        for hit in hits:
            if not isinstance(hit, dict):
                continue
            if exact and (hit.get("display") or {}).get("name") != symbol:
                continue
            node = hit.get("node_id")
            if isinstance(node, str) and node:
                return node
        return None

    def verify_graph_read(self, generation: str) -> bool:
        node = self._probe_nodes.get(generation)
        if node is None:
            for symbol in self.seed_symbols:
                node = self.lookup_node(symbol, generation)
                if node is not None:
                    self._probe_nodes[generation] = node
                    break
        if node is None:
            return False
        # Callees opens the native Catalog and rejects absent seeds. Even an
        # empty completed page proves a real read of the verified generation.
        call = self.tool("tracedecay_callees",
                         {"node_id": node, "maximum_depth": 1, "format": "json"})
        value = structured_result(call)
        self.last_readiness["graph_read"] = value or {
            "ok": call.ok, "stderr": call.stderr[-2000:].decode(errors="replace")}
        if not current_graph_page(value, generation):
            return False
        status = self.status_payload()
        self.last_readiness["after_read_status"] = status
        if current_generation(status) != generation:
            return False
        self.record("readiness", "verified_graph_read", generation_id=generation,
                    node_id=node, result=value, status_after=status)
        return True

    def wait_for_ready(self, lane, previous_generation, verify_generation=None):
        pid = self.daemon_pid()
        start = time.perf_counter()
        deadline = time.monotonic() + self.index_timeout
        peak_rss_kb = None
        polls = 0
        while time.monotonic() <= deadline:
            self.daemon_pid()
            memory = BENCH.proc_status(pid)
            if memory and "VmRSS" in memory:
                peak_rss_kb = max(peak_rss_kb or 0, memory["VmRSS"])
            status = self.status_payload()
            polls += 1
            self.last_readiness = {"lane": lane, "status": status, "status_polls": polls}
            freshness = (status or {}).get("code_index_freshness") or {}
            worktree = freshness.get("worktree") or {}
            serving = worktree.get("code_graph_serving") or {}
            self.last_readiness["freshness_status"] = freshness.get("status")
            self.last_readiness["serving_state"] = serving.get("state")
            if status is not None and "code_index_freshness" not in status:
                raise AuditError("status schema omitted code_index_freshness")
            if serving.get("state") == "refused":
                raise AuditError(f"the daemon refused to serve a graph: {serving}")
            generation = current_generation(status)
            if (generation is not None and generation != previous_generation
                    and time.monotonic() <= deadline
                    and self.verify_graph_read(generation)
                    and (verify_generation is None or verify_generation(generation))
                    and time.monotonic() <= deadline):
                return {"wall_ms": (time.perf_counter() - start) * 1000,
                        "peak_daemon_rss_kb": peak_rss_kb,
                        "generation_id": generation, "status_polls": polls}
            time.sleep(min(1, max(0, deadline - time.monotonic())))
        raise AuditError(f"{lane}: no completed native read of the current verified "
                         f"generation within {self.index_timeout} s")

    def edited_symbol_in_generation(self, symbol: str, generation: str) -> bool:
        node = self.lookup_node(symbol, generation, exact=True)
        status = self.status_payload()
        self.last_readiness["after_edit_search_status"] = status
        if node is None or current_generation(status) != generation:
            return False
        self.record("edit_reconcile", "verified_edited_symbol", symbol=symbol,
                    node_id=node, generation_id=generation)
        return True

    def lane_cli_startup(self):
        with self.phase("cli_startup"):
            super().lane_cli_startup()

    def lane_daemon_start(self):
        with self.phase("daemon_start"):
            super().lane_daemon_start()

    def lane_index(self):
        with self.phase("initial_publication_and_verification"):
            super().lane_index()

    def lane_request(self):
        with self.phase("warm_graph_reads"):
            super().lane_request()

    def lane_memory(self, phase):
        with self.phase("memory_" + phase):
            super().lane_memory(phase)

    def lane_edit_reconcile(self):
        # A predecessor may need reseating after warm samples. Account for
        # that actual read separately from work caused by the source edit.
        with self.phase("predecessor_graph_preflight"):
            prepared = self.prepare_edit()
        with self.phase("successor_publication_and_verification"):
            self.edit_and_verify(prepared)

    def prepare_edit(self):
        # Keep the benchmark's tracked-file/symlink boundary and verify the
        # predecessor before beginning the successor's syscall interval.
        listing = subprocess.run(
            ["git", "-C", str(self.repo), "ls-files", "-z", "--", "*.rs", "*.py"],
            capture_output=True, check=True,
        ).stdout
        repo_root = self.repo.resolve()
        selected = None
        for raw_name in listing.split(b"\0"):
            if not raw_name:
                continue
            name = os.fsdecode(raw_name)
            candidate = self.repo / name
            if (not candidate.is_symlink() and candidate.is_file()
                    and candidate.resolve().is_relative_to(repo_root)):
                selected = (name, candidate)
                break
        if selected is None:
            raise AuditError("edit_reconcile: no tracked regular .rs or .py file")
        tracked_file, target = selected
        symbol, edit = response_fixture_source(target)
        if symbol in target.read_text(encoding="utf-8"):
            raise AuditError("response fixture symbol already exists in the selected source")
        previous_generation = current_generation(self.status_payload())
        if previous_generation is None or not self.verify_graph_read(previous_generation):
            raise AuditError("edit_reconcile: no verified current graph read before editing")
        return tracked_file, target, symbol, edit, previous_generation

    def edit_and_verify(self, prepared):
        tracked_file, target, symbol, edit, previous_generation = prepared
        proof_log = self.run_dir / "daemon.log"
        proof_offset = proof_log.stat().st_size
        start = time.perf_counter()
        rss_sampler = BENCH.DaemonRssSampler(self.daemon_pid())
        rss_sampler.start()
        try:
            with target.open("a", encoding="utf-8") as handle:
                handle.write(edit)
            sync = self.require(self.client(["sync"]), "semantic source sync")
            ready = self.wait_for_ready(
                "edit_reconcile", previous_generation,
                lambda generation: self.edited_symbol_in_generation(symbol, generation),
            )
            ready_at = time.perf_counter()
        finally:
            peak_rss_kb = rss_sampler.stop()
        if peak_rss_kb is None:
            ready.pop("peak_daemon_rss_kb", None)
            ready["unsupported"] = "daemon RSS sampling unavailable"
        else:
            ready["peak_daemon_rss_kb"] = peak_rss_kb
            ready["peak_rss_source"] = "linux_proc"
        self.generation = ready["generation_id"]
        self.response_fixture = {"symbol": symbol, "body": edit.strip("\n"),
                                 "file": tracked_file, "extension_bytes": len(edit.encode()),
                                 "padding_chars": SOURCE_BODY_PADDING_CHARS}
        work = BENCH.sealed_source_work(proof_log, proof_offset)
        self.record("edit_reconcile", "sealed_source_work", **(work if work is not None else {
            "unavailable": "no complete sealed source proof telemetry in measured window"}))
        self.record("edit_reconcile", "sync_request", wall_ms=sync.wall_ms)
        self.record("edit_reconcile", "edited_file", path=tracked_file, symbol=symbol,
                    extension_bytes=self.response_fixture["extension_bytes"],
                    padding_chars=SOURCE_BODY_PADDING_CHARS)
        self.record("edit_reconcile", "edit_to_ready",
                    **{**ready, "wall_ms": (ready_at - start) * 1000})

    def require(self, call, operation: str):
        if not call.ok:
            raise AuditError(f"{operation} failed: {call.stderr[-2000:].decode(errors='replace')}")
        return call

    def transcript_call(self, name, operation, call):
        # Keep full private-fixture receipts on disk and bounded diagnostics in
        # worker.json even when the next parser rejects the native response.
        self._transcript_call_count += 1
        directory = self.out / "transcript-receipts"
        directory.mkdir(exist_ok=True)
        stem = f"{self._transcript_call_count:04d}-{operation}"
        stdout_path, stderr_path = directory / (stem + ".stdout"), directory / (stem + ".stderr")
        stdout_path.write_bytes(call.stdout)
        stderr_path.write_bytes(call.stderr)
        receipt = {
            "phase": name, "operation": operation, "ok": call.ok,
            "stdout": call.stdout[:16384].decode(errors="replace"),
            "stderr": call.stderr[:4096].decode(errors="replace"),
            "stdout_bytes": len(call.stdout), "stderr_bytes": len(call.stderr),
            "stdout_truncated": len(call.stdout) > 16384, "stderr_truncated": len(call.stderr) > 4096,
            "stdout_file": str(stdout_path.relative_to(self.out)),
            "stderr_file": str(stderr_path.relative_to(self.out)),
        }
        self.last_transcript_call = receipt
        self.record(name, "native_call", **receipt)
        return self.require(call, name + "/" + operation)

    @staticmethod
    def transcript_deadline(name, deadline):
        if time.monotonic() > deadline:
            raise AuditError(f"{name}: fresh project/profile convergence and all 64 exact "
                             "transcript messages were not verified within 120 s")

    def session_convergence(self, name, deadline, baseline=None, triggered_at=None):
        while True:
            observed = {}
            for scope in ("project", "user"):
                self.transcript_deadline(name, deadline)
                call = self.transcript_call(
                    name, "lcm_" + scope,
                    self.tool("tracedecay_lcm_status", {"storage_scope": scope, "format": "json"}))
                observed[scope] = session_projection(structured_result(call))
                self.transcript_deadline(name, deadline)
            label = "baseline" if baseline is None else "after_import"
            self.transcript_scans[name][label] = observed
            ready = all(converged_projection(value) for value in observed.values())
            if baseline is not None:
                ready = ready and all(
                    observed[scope]["convergence"]["epoch"] > baseline[scope]["convergence"]["epoch"]
                    and observed[scope]["convergence"]["converged_at_unix_micros"] >= triggered_at
                    for scope in observed)
            self.transcript_deadline(name, deadline)
            if ready:
                self.record(name, "verified_" + label + "_convergence", scopes=observed)
                return observed
            time.sleep(min(0.5, max(0, deadline - time.monotonic())))

    def transcript_import(self):
        self.import_and_search("transcript_import", seed=True)
        self.import_and_search("transcript_unchanged_scan")

    def write_transcripts(self):
        source = Path(self.env["CODEX_HOME"]) / "sessions" / "2026" / "01" / "01"
        source.mkdir(parents=True)
        for index in range(64):
            session = f"019a0000-0000-7000-8000-{index:012d}"
            marker = f"{self.session_marker}item{index:04d} native message {index:04d}"
            rows = [
                {"timestamp": "2026-01-01T00:00:00.000Z", "type": "session_meta",
                 "payload": {"id": session, "cwd": str(self.repo), "model_provider": "openai"}},
                {"timestamp": "2026-01-01T00:00:01.000Z", "type": "event_msg",
                 "payload": {"type": "item_completed", "item": {
                     "type": "UserMessage", "id": f"user-item-{session}",
                     "content": [{"type": "text", "text": marker}],
                 }}},
            ]
            path = source / f"rollout-2026-01-01T00-00-00-{session}.jsonl"
            path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
            settled = time.time() - 10
            os.utime(path, (settled, settled))

    def import_and_search(self, name: str, seed: bool = False):
        with self.phase(name):
            deadline = time.monotonic() + 120
            self.transcript_scans[name] = {}
            # Observe a settled baseline before writing new provider inputs.
            # Each explicit wake must later publish a newer convergence event.
            baseline = self.session_convergence(name, deadline)
            if seed:
                self.write_transcripts()
            self.transcript_deadline(name, deadline)
            triggered_at = time.time_ns() // 1000
            imported = self.transcript_call(
                name, "import",
                self.client(["sessions", "import", "--project-path", str(self.repo)]))
            self.transcript_deadline(name, deadline)
            key = scheduled_import_receipt(imported.stdout, self.repo)
            self.transcript_scans[name]["scheduling_key"] = key
            self.transcript_scans[name]["triggered_at_unix_micros"] = triggered_at
            self.transcript_deadline(name, deadline)
            status = self.transcript_call(
                name, "sync_status",
                self.client(["sessions", "sync-status", "--idempotency-key", key,
                             "--project-path", str(self.repo), "--json"]))
            self.transcript_deadline(name, deadline)
            journal = json.loads(status.stdout)
            validate_import_journal(journal, key)
            self.record(name, "verified_scheduling", receipt=journal)
            self.transcript_scans[name]["scheduling_receipt"] = journal
            # Import deliberately finishes with Partial scheduling coverage.
            # Its immutable journal cannot certify background catch-up.
            self.session_convergence(name, deadline, baseline, triggered_at)
            pending = {
                f"{self.session_marker}item{index:04d}": {
                    f"{self.session_marker}item{index:04d} native message {index:04d}"
                } for index in range(64)
            }
            verified = set()
            while pending:
                for query, expected in list(pending.items()):
                    self.transcript_deadline(name, deadline)
                    call = self.transcript_call(
                        name, "search",
                        self.client(["sessions", "search", query, "--provider", "codex",
                                     "--project-path", str(self.repo), "--limit", "50", "--json"]))
                    payload = json.loads(call.stdout)
                    results = payload.get("results", [])
                    matched = {row.get("message", {}).get("text") for row in results}
                    if expected <= matched:
                        verified.update(expected)
                        del pending[query]
                self.transcript_deadline(name, deadline)
                if not pending:
                    self.record(name, "verified_import", expected_messages=64,
                                observed_results=len(verified))
                    self.transcript_scans[name]["verified_messages"] = len(verified)
                    return
                time.sleep(min(0.5, max(0, deadline - time.monotonic())))

    def response_handles(self):
        with self.phase("response_handle_publish"):
            fixture = self.response_fixture
            if fixture is None:
                raise AuditError("the semantic edit did not publish the response fixture")
            node = self.lookup_node(fixture["symbol"], self.generation, exact=True)
            if node is None:
                raise AuditError("response fixture is not in the verified successor graph")
            call = self.require(self.tool("tracedecay_grep", {
                "pattern": fixture["symbol"], "fixed_strings": True, "case_sensitive": True,
                "path_glob": fixture["file"], "context_lines": 2,
                "max_results": PADDING_LINES + 1, "format": "json",
            }), "response fixture search")
            envelope = json.loads(call.stdout)
            if not matches_response_fixture(structured_result(call), fixture, node):
                raise AuditError("response source body does not match the exact semantic edit")
            truncated = None
            for block in envelope.get("content", []):
                try:
                    value = json.loads(block.get("text", ""))
                except (ValueError, TypeError):
                    continue
                if isinstance(value, dict) and isinstance(value.get("handle"), str):
                    truncated = value
                    break
            if (truncated is None or truncated.get("truncated") is not True
                    or not isinstance(truncated.get("preview"), str)
                    or len(truncated["preview"]) < 1000
                    or type(truncated.get("original_chars")) is not int
                    or truncated["original_chars"] <= SOURCE_BODY_PADDING_CHARS):
                raise AuditError("the oversized exact source body did not publish a response handle")
            handle = truncated["handle"]
            # preview is a prefix of the actual original serialized response,
            # not a Python reserialization with possibly different key order.
            expected_page = truncated["preview"][:1000]
            self.record("response_handle_publish", "verified_exact_body", handle=handle,
                        symbol=fixture["symbol"], extension_bytes=fixture["extension_bytes"],
                        body_chars=len(fixture["body"]), original_chars=truncated["original_chars"],
                        body_sha256=hashlib.sha256(fixture["body"].encode()).hexdigest())
        with self.phase("response_handle_retrieve"):
            call = self.require(self.tool("tracedecay_retrieve",
                                          {"handle": handle, "offset": 0, "max_chars": 1000,
                                           "format": "json"}), "response retrieve")
            payload = structured_result(call) or {}
            if (payload.get("handle") != handle or payload.get("offset") != 0
                    or payload.get("content") != expected_page):
                raise AuditError("response handle page differs from the original serialized response")
            self.record("response_handle_retrieve", "verified_page", chars=len(expected_page),
                        page_sha256=hashlib.sha256(expected_page.encode()).hexdigest())

    def restore(self):
        with self.phase("daemon_stop_before_restore"):
            self.stop_daemon()
        # The prior process is reaped. Only its own socket is removed; the
        # private durable profile is deliberately retained across restart.
        self.socket.unlink(missing_ok=True)
        self.socket = self.run_dir / "restore-sock" / "d.sock"
        self.env["TRACEDECAY_DAEMON_SOCKET"] = str(self.socket)
        with self.phase("cold_restore_and_reseat"):
            BENCH.Run.lane_daemon_start(self)
            ready = self.wait_for_ready("restore", None)
            self.generation = ready["generation_id"]
            self.record("restore", "ready", **ready)
        self.import_and_search("transcript_restart_scan")

    def maintenance(self, seconds: int):
        with self.phase("maintenance_and_storage_report"):
            before = self.inventory()
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                self.daemon_pid()
                time.sleep(min(0.5, max(0, deadline - time.monotonic())))
            report = self.require(self.client(["storage", "report", "--json"]), "storage report")
            # A parsed report is evidence of the real public read path, even
            # if it truthfully reports partial coverage.
            payload = json.loads(report.stdout)
            self.record("maintenance", "observation", before=before, after=self.inventory(),
                        seconds=seconds, storage_report=payload)

    def inventory(self):
        def count(pattern):
            files = total_bytes = vanished = 0
            for path in self.profile.rglob(pattern):
                try:
                    if path.is_file() and not path.is_symlink():
                        total_bytes += path.stat().st_size
                        files += 1
                except FileNotFoundError:
                    vanished += 1
            return {"files": files, "bytes": total_bytes, "vanished_during_observation": vanished}
        return {"source_payload": count("segment-*.json"),
                "native_receipts": count("sealed.json"),
                "text_artifacts": count("text-artifact-*.bin")}


def create_run_directory() -> Path:
    # strace's descriptor annotations use canonical paths, including when
    # the operator's TMPDIR contains symlinks.
    run_dir = Path(tempfile.mkdtemp(prefix="tdopens.")).resolve()
    run_dir.chmod(0o700)
    return run_dir


def worker(args) -> int:
    revision = subprocess.run(["git", "-C", args.target_repo, "rev-parse", "HEAD"],
                              check=True, capture_output=True, text=True).stdout.strip()
    run_dir = create_run_directory()
    run = AuditRun(args, run_dir, revision)
    roots = {"profile": str(run.profile), "repo": str(run.repo), "run": str(run_dir)}
    (run.out / "roots.json").write_text(json.dumps(roots, sort_keys=True) + "\n")
    error = None
    try:
        run.execute()
        # The general benchmark records refusals for observation. This audit
        # cannot qualify a low-open path that never completed its real read.
        samples = [json.loads(line) for line in
                   (run.out / "samples.jsonl").read_text(encoding="utf-8").splitlines()]
        run.coverage_gaps.extend(sampled_read_gaps(samples, args.samples))
        run.transcript_import()
        run.response_handles()
        run.restore()
        run.maintenance(args.maintenance_seconds)
    except (AuditError, BENCH.HarnessError, OSError, ValueError, subprocess.CalledProcessError) as caught:
        error = str(caught)
        print(error, file=sys.stderr)
    finally:
        with run.phase("shutdown"):
            run.stop_daemon()
        log = run_dir / "daemon.log"
        if log.exists():
            shutil.copyfile(log, run.out / "daemon.log")
        run.rows.close()
        shutil.rmtree(run_dir)
    complete = error is None and not run.coverage_gaps
    (run.out / "worker.json").write_text(json.dumps(
        {"complete": complete, "error": error, "coverage_gaps": run.coverage_gaps,
         "last_readiness": run.last_readiness, "target_revision": revision,
         "transcript_scans": run.transcript_scans,
         "last_transcript_call": run.last_transcript_call,
         "semantic_extension_bytes": (run.response_fixture or {}).get("extension_bytes"),
         "semantic_padding_chars": SOURCE_BODY_PADDING_CHARS}, sort_keys=True) + "\n")
    return 0 if complete else 2


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", required=True)
    parser.add_argument("--target-repo", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--samples", type=int, default=3)
    parser.add_argument("--index-timeout", type=int, default=600)
    parser.add_argument("--maintenance-seconds", type=int, default=30)
    parser.add_argument("--timeout", type=int, default=1800)
    parser.add_argument("--seed-symbol", action="append")
    parser.add_argument("--worker", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    args.skip_edit_reconcile = False
    args.bin = str(Path(args.bin).resolve())
    args.target_repo = str(Path(args.target_repo).resolve())
    args.out = str(Path(args.out).resolve())
    if args.worker:
        return worker(args)
    if not sys.platform.startswith("linux") or shutil.which("strace") is None:
        parser.error("Linux and strace are required")
    if args.samples < 1 or args.maintenance_seconds < 0 or args.index_timeout < 1:
        parser.error("invalid sample count or time bound")
    if not os.access(args.bin, os.X_OK):
        parser.error("--bin must name a prebuilt executable")
    dirty = subprocess.run(["git", "-C", args.target_repo, "status", "--porcelain"],
                           check=True, capture_output=True, text=True).stdout
    if dirty.strip():
        parser.error("--target-repo must be a clean git checkout")
    out = Path(args.out)
    if out.exists() and any(out.iterdir()):
        parser.error("--out must be absent or empty; preserve previous audit evidence")
    raw = out / "raw"
    raw.mkdir(parents=True)
    command = ["strace", "--kill-on-exit", "-ff", "-qq", "-ttt", "-yy", "-s", "4096",
               "-e", "trace=" + ",".join(TRACE_CALLS), "-o", str(raw / "trace"),
               sys.executable, str(Path(__file__).resolve()), *sys.argv[1:], "--worker"]
    try:
        observed = subprocess.run(command, timeout=args.timeout, check=False)
        phases = [json.loads(line) for line in (out / "phases.jsonl").read_text().splitlines()]
        roots = json.loads((out / "roots.json").read_text())
        summary = summarize(raw, phases, roots, args.bin)
        summary["worker"] = json.loads((out / "worker.json").read_text())
        with Path(args.bin).open("rb") as handle:
            summary["binary_sha256"] = hashlib.file_digest(handle, "sha256").hexdigest()
        summary["strace_version"] = subprocess.run(
            ["strace", "--version"], check=True, capture_output=True, text=True).stdout.splitlines()[0]
        phase_error = None
        try:
            validate_phases(phases)
        except AuditError as error:
            phase_error = str(error)
        summary["phase_validation_error"] = phase_error
        summary["complete"] = (observed.returncode == 0 and summary["worker"]["complete"]
                               and phase_error is None)
        (out / "summary.json").write_text(json.dumps(summary, indent=2, sort_keys=True) + "\n")
        lines = ["# File-open audit", "", f"Binary SHA256: `{summary['binary_sha256']}`",
                 f"Complete: {summary['complete']}",
                 f"Semantic extension: {summary['worker'].get('semantic_extension_bytes')} bytes "
                 f"({SOURCE_BODY_PADDING_CHARS} ASCII padding characters)", "",
                 "| Phase | Process | Family | Attempts | Successes | Failed | Unique paths |",
                 "| --- | --- | --- | ---: | ---: | ---: | ---: |"]
        for row in summary["rows"]:
            lines.append(f"| {row['phase']} | {row['role']} | {row['family']} | "
                         f"{row['attempts']} | {row['successes']} | {row['failures']} | "
                         f"{row['unique_paths']} |")
        lines += ["", *summary["notes"]]
        (out / "summary.md").write_text("\n".join(lines) + "\n")
        print(json.dumps({"complete": summary["complete"],
                          "counted_open_attempts": summary["counted_open_attempts"],
                          "summary": str(out / "summary.json")}, sort_keys=True))
        return 0 if summary["complete"] else 2
    except (AuditError, OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"file-open audit failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
