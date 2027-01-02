#!/usr/bin/env python3
"""Run xyOps jobs for the owner's pull requests and for tracked default branches.

xyOps is only on the tailnet, so GitHub cannot call it. This program asks GitHub
through `gh`, starts each configured job for new commits, stops superseded
jobs, and posts each result as a commit status. See README.md.
"""

from __future__ import annotations

import calendar
import hashlib
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request
from fnmatch import fnmatchcase
from functools import lru_cache
from itertools import takewhile
from pathlib import Path, PurePosixPath
from statistics import median
from typing import NamedTuple

OWNER_ID = 25274700
# Same inputs as the T3 Code fork's native-federation-build.yml.
NATIVE_FEDERATION_PATHS = (
    ".github/workflows/native-federation-build.yml",
    ".github/actions/setup-ci-deps/**",
    ".github/actions/drop-checkout-credentials/**",
    "apps/mobile/**",
    "apps/server/**",
    "packages/plugin-api/**",
    "packages/contracts/**",
    "packages/client-runtime/**",
    "packages/shared/**",
    "examples/plugin-thread-context/**",
    "scripts/feature-plugin-smoke-selection.ts",
    "scripts/fixtures/native-federation/**",
    "scripts/check-native-federation-device.ts",
    "scripts/mobile-native-client.ts",
    "scripts/mobile-behavior/**",
    "scripts/lib/third-party-licenses.ts",
    "third-party-licenses.config.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "package.json",
    "patches/**",
)
REPOSITORIES = {
    "ScriptedAlchemy/tracedecay": {
        "branch": "master",
        "status_dispatch": "tracedecay-xyops-result",
        "relay_status": "TraceDecay CI",
        "events": {
            # The full plugin and journey suites. They do not hold up a merge, so each push to master gets its own result.
            "t3linux": {
                "status": "xyOps / T3 Linux tests", "required": False,
                "every_default_commit": True, "tell_pull_requests": True,
            },
            "tdmac": {
                "status": "xyOps / TraceDecay macOS",
                "required": False,
                "cancel_superseded": False,
                "verify_head_ref": True,
                # Same paths as td-remote-t3-bazel.yml.
                "pr_paths": (
                    ".github/workflows/td-remote-t3-bazel.yml",
                    ".github/tools/remote-canary/**",
                    ".github/actions/package-t3-companion/**",
                    ".github/actions/test-installed-t3-companion/**",
                    ".release-please-manifest.json",
                    ".github/actions/setup-bazel/**",
                    ".github/actions/setup-pnpm/**",
                    "engine/**",
                    "dashboard/src/viz/**",
                    "tests/fixtures/**",
                    "dashboard/src/workspaces/agents/**",
                    "dashboard/src/workspaces/loom/**",
                    "dashboard/scripts/bramblewick-*/**",
                    "dashboard/package.json",
                    "plugin/t3/**",
                    "MODULE.bazel*",
                    ".bazel*",
                    "package.json",
                    "pnpm-*.yaml",
                ),
            },
            "tdhermeticevals": {
                "status": "xyOps / Hermetic evaluation regressions", "required": False,
                "pr_paths": (
                    "evals/agent_adoption/**", "scripts/lib/portable_process.py", "scripts/test-portable-process.py",
                    ".github/workflows/hermetic-evals.yml",
                ),
            },
            "tdbramblewickterrain": {
                "status": "xyOps / Terrain, shoreline and map in Chromium", "required": False,
                "pr_paths": (
                    ".github/workflows/bramblewick-terrain.yml",
                    "dashboard/e2e/terrain/**",
                    "dashboard/package.json",
                    "dashboard/src/workspaces/agents/squad/village/**",
                ),
            },
            "tdbramblewickblender": {
                "status": "xyOps / Bramblewick Blender round trip", "required": False,
                "pr_paths": (
                    ".github/workflows/bramblewick-blender.yml",
                    "dashboard/scripts/bramblewick-blender/**",
                    "dashboard/src/workspaces/agents/squad/village/**",
                ),
            },
            "tdupstreamcompat": {
                "status": "xyOps / Bazel 10 readiness", "required": False,
                "pr_paths": (".github/workflows/upstream-compat.yml",),
            },
            "tdsdkconformance": {
                "status": "xyOps / Installed SDK, CLI, and dashboard", "required": False,
                "skip_drafts": True,
                "pr_paths": (
                    ".github/actions/**",
                    ".github/tools/remote-canary/package*.json",
                    ".github/workflows/**",
                    ".github/release-targets.json",
                    ".bazelignore",
                    ".bazelrc",
                    ".bazelversion",
                    ".release-please-manifest.json",
                    "BUILD.bazel",
                    "MODULE.bazel",
                    "MODULE.bazel.lock",
                    "engine/**",
                    "tests/fixtures/packaged_host_events/**",
                    "dashboard/**",
                    "plugin/t3/**",
                    "sdks/typescript/**",
                    "patches/**",
                    "scripts/bazel/**",
                    "scripts/bench-installed-ingestion.py",
                    ".github/tools/remote-canary/node-test.sh",
                    "scripts/check-sdk-publish-workflow.py",
                    "scripts/test-check-sdk-publish-workflow.py",
                    "scripts/extract-npm-pack-filename.py",
                    "scripts/check-github-hosted-runners.py",
                    "scripts/test-check-github-hosted-runners.py",
                    "scripts/test-release-bazel-setup.py",
                    "scripts/package-dashboard.py",
                    "scripts/publish-npm-packages*.mjs",
                    "scripts/npm-registry-fixture.mjs",
                    "package.json",
                    "pnpm-lock.yaml",
                    "pnpm-workspace.yaml",
                    "version.txt",
                ),
            },
            "tdpluginvalidation": {
                "status": "xyOps / Plugin validation", "required": False,
                "pr_paths": (
                    "plugin/**", "tests/fixtures/cursor-schemas/**", "scripts/check-agent-guidance.mjs",
                    "scripts/published-tools.mjs",
                    "tests/agent_guidance_check_test.mjs", "package.json", "pnpm-lock.yaml",
                    ".github/workflows/plugin-validation.yml",
                ),
            },
            "tdlinuxci": {
                "status": "xyOps / TraceDecay Linux CI",
                "required": True,
                "pull_metadata": True,
                # It includes the real TraceDecay run.
                "every_default_commit": True,
                "tell_pull_requests": True,
            },
        },
    },
    "ScriptedAlchemy/t3code": {
        "branch": "main",
        "events": {
            "t3forklinux": {
                "status": "xyOps / T3 Code Linux CI",
                "required": True,
                "pull_requests_only": True,
            },
            "t3nativebundles": {
                "status": "xyOps / T3 native federation bundles",
                "required": False,
                "skip_drafts": True,
                # Optional 20-minute jobs must not hold the slots that Linux CI waits for.
                "after": "t3forklinux",
                "pr_paths": NATIVE_FEDERATION_PATHS,
            },
            "t3ios": {
                "status": "xyOps / T3 iOS interactions",
                "required": False,
                "cancel_superseded": False,
                "verify_head_ref": True,
                # Only the iOS gate requests simulator time. Linux routing is independent.
                "pr_label": "t3-ios-ready",
                "pr_paths": NATIVE_FEDERATION_PATHS,
            },
            "t3mobile": {
                "status": "xyOps / T3 mobile native checks",
                "required": False,
                "cancel_superseded": False,
                "verify_head_ref": True,
                "check_default_branch": True,
                # Fork CI waits for this status on the commit of each run, also when main has moved on.
                "every_default_commit": True,
                # Same inputs as MOBILE_NATIVE in the fork's ci-changes.cjs.
                "pr_paths": (
                    "apps/mobile/**/*.swift", "apps/mobile/**/*.kt", "apps/mobile/**/*.kts",
                    "apps/mobile/.swiftlint.yml", "apps/mobile/detekt.yml",
                    "apps/mobile/.editorconfig", "apps/mobile/Brewfile",
                    "scripts/mobile-native-static-check.ts", "package.json",
                    ".github/workflows/ci.yml", ".github/workflows/fork-ci.yml",
                    ".github/scripts/ci-changes.cjs", ".github/actions/ci-changes/**",
                ),
            },
        },
    },
}
XYOPS = os.environ.get("XYOPS_URL", "http://100.125.144.4:5522")
HOME = Path(os.environ.get("XYOPS_BRIDGE_HOME", Path.home() / ".config/xyops"))


class Target(NamedTuple):
    sha: str
    base: str
    head_ref: str
    base_sha: str = ""
    draft: bool = False
    labels: tuple[str, ...] = ()

    def scope(self) -> str:
        return hashlib.sha256(f"{self.head_ref}\0{self.base}".encode()).hexdigest()[:16]

    def params(self, metadata: bool) -> dict:
        params = {"ref": self.sha, "merge": self.base}
        if metadata:
            params.update(head_ref=self.head_ref, base_sha=self.base_sha, draft="true" if self.draft else "false")
        return params


def wanted(repository: str, branch: str, pulls: list[dict], head: str) -> dict[str, Target]:
    """The commit to test for each target, and the branch it merges into. A fork's code never runs here."""
    targets = {branch: Target(head, "", branch)}
    for pull in pulls:
        source = pull["head"]["repo"] or {}
        if pull["user"]["id"] == OWNER_ID and source.get("full_name") == repository:
            targets[f"#{pull['number']}"] = Target(
                pull["head"]["sha"], pull["base"]["ref"], pull["head"].get("ref", ""),
                pull["base"].get("sha", ""), pull.get("draft", False),
                tuple(label["name"] for label in pull.get("labels", ())),
            )
    return targets


def plan(branch: str, targets: dict[str, Target], jobs: dict[str, dict],
         *, metadata: bool = False, cancel_superseded: bool = True) -> tuple[list[str], list[str]]:
    """A running default-branch job finishes, even when the branch advances.

    A pull request that moves to another base is tested again: its old result merged into the old base.
    """
    def request(target: Target) -> tuple:
        return (target.sha, target.scope(), target.draft) if metadata else (target.sha, target.base)

    def recorded(job: dict) -> tuple:
        if metadata:
            return (job["sha"], job["scope"], job["draft"])
        return (job["sha"], job["base"])

    stop = [
        key for key, job in jobs.items()
        if not job["done"] and job["target"] != branch
        and (job["target"] not in targets
             or (cancel_superseded and request(targets[job["target"]]) != recorded(job)))
    ]
    known = {(job["target"], recorded(job)) for key, job in jobs.items() if not job.get("stopped") and key not in stop}
    busy = {job["target"] for key, job in jobs.items() if not job["done"] and key not in stop}
    start = [name for name, target in targets.items() if (name, request(target)) not in known and name not in busy]
    return stop, start


class Missing(Exception):
    """xyOps does not know the job."""


def attempt(action, *arguments) -> None:
    """One target that fails must not hold up the others. The next turn tries it again."""
    try:
        action(*arguments)
    except Exception as error:
        print(f"{time.strftime('%F %T')} {type(error).__name__}: {error}", file=sys.stderr, flush=True)


github_cache: dict[str, tuple[str, object]] = {}
github_retry_at = 0.0


def github(repository: str, path: str, *, method: str = "", **fields: str) -> object:
    global github_retry_at
    if time.time() < github_retry_at:
        raise RuntimeError(f"GitHub API rate limited until {time.ctime(github_retry_at)}")

    endpoint = f"repos/{repository}/{path}"
    command = ["gh", "api", "--include", endpoint]
    if method:
        command += ["--method", method]
    cacheable = not method and not fields and "/files?" not in path
    cached = github_cache.get(endpoint) if cacheable else None
    if cached:
        command += ["-H", f"If-None-Match: {cached[0]}"]
    for name, value in fields.items():
        command += ["-f", f"{name}={value}"]
    done = subprocess.run(command, capture_output=True, text=True, timeout=15)

    header, _, body = done.stdout.partition("\n\n")
    status, *lines = header.splitlines() or [""]
    headers = {}
    for line in lines:
        name, _, value = line.partition(":")
        headers[name.lower()] = value.strip()
    if headers.get("x-ratelimit-remaining") == "0":
        github_retry_at = float(headers["x-ratelimit-reset"])
    if "retry-after" in headers:
        github_retry_at = max(github_retry_at, time.time() + int(headers["retry-after"]))
    if status.split()[1:2] == ["304"] and cached:
        return cached[1]
    if done.returncode:
        if "secondary rate limit" in done.stderr.lower() and github_retry_at <= time.time():
            github_retry_at = time.time() + 60
        raise RuntimeError(f"gh api {endpoint}: {done.stderr.strip()[:200]}")
    result = json.loads(body) if body else None
    if cacheable and "etag" in headers:
        github_cache[endpoint] = (headers["etag"], result)
    return result


def open_pulls(repository: str) -> list[dict]:
    pulls = []
    page = 1
    while True:
        batch = github(repository, f"pulls?state=open&per_page=100&page={page}")
        pulls.extend(batch)
        if len(batch) < 100:
            return pulls
        page += 1


@lru_cache(maxsize=512)
def pull_paths(repository: str, number: int, head: str, base: str) -> tuple[str, ...] | None:
    """Cache the three-dot changed files for this head/base pair. None means the API capped the list."""
    paths = []
    for page in range(1, 31):
        files = github(repository, f"pulls/{number}/files?per_page=100&page={page}")
        for file in files:
            paths.append(file["filename"])
            if "previous_filename" in file:
                paths.append(file["previous_filename"])
        if len(files) < 100:
            return tuple(paths)
    return None


def matches_paths(paths: tuple[str, ...], patterns: tuple[str, ...]) -> bool:
    for pattern in patterns:
        if pattern.endswith("/**"):
            if any(fnmatchcase(path, pattern[:-1]) for path in paths):
                return True
            continue
        folder, recursive, name = pattern.partition("/**/")
        if recursive:
            if any(path.startswith(f"{folder}/") and fnmatchcase(PurePosixPath(path).name, name) for path in paths):
                return True
            continue
        glob = PurePosixPath(pattern)
        for path in map(PurePosixPath, paths):
            if path.parent == glob.parent and fnmatchcase(path.name, glob.name):
                return True
    return False


def xyops(call: str, body: dict | None = None) -> dict:
    request = urllib.request.Request(
        f"{XYOPS}/api/app/{call}",
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "X-API-Key": (HOME / "bridge-key").read_text().strip()},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        answer = json.load(response)
    if answer.get("code") and call.startswith("get_job"):
        raise Missing(call)
    if answer.get("code"):
        raise RuntimeError(f"xyOps {call}: {answer.get('description')}")
    return answer


# Full T3 suites on ubuntu-main. On 2026-12-28 they passed with three at once, and with
# more than four they ran into their time limits. TraceDecay's turn comes first, so it
# leaves one place for T3 Code.
AT_ONCE = (({"t3linux", "t3forklinux"}, 3), ({"t3linux"}, 2), ({"tdmac"}, 1))
# A release always goes first on the MacBook. These workflows build or test one there.
MAC_EVENTS = {"tdmac", "t3ios", "t3mobile"}
RELEASES = {
    "ScriptedAlchemy/tracedecay": ("release.yml", "release-beta.yml", "td-remote-t3-bazel.yml", "t3-companion-release.yml"),
    "ScriptedAlchemy/t3code": ("fork-release.yml",),
}
MACBOOK = ("ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "IdentityAgent=none", "macbook-pro")
NEARLY_DONE = 900  # Seconds. A test with less than this left may finish first.
releasing: set[str] = set()
durations: dict[str, tuple[float, int]] = {}


def mac_workspaces(remove: list[str]) -> list[str]:
    """Use the same isolated account as mac-job.sh, without sending the bridge key."""
    script = Path(__file__).with_name("mac-workspaces.py").read_text()
    request = {"script": script, "env": {"REMOVE_WORKSPACES": json.dumps(remove)}}
    result = subprocess.run(
        [*MACBOOK, "sudo -nH -u xyops-ci /usr/local/libexec/xyops-mac-fleet"],
        input=json.dumps(request) + "\n", capture_output=True, text=True,
        timeout=300 if remove else 20, check=True,
    )
    return json.loads(result.stdout)


def reclaim_mac_workspaces() -> None:
    # A stop request can precede actual termination. Only the conductor's final
    # result counts, even for jobs the bridge has already replaced or forgotten.
    remove = []
    for name in mac_workspaces([]):
        if not re.fullmatch(r"j[A-Za-z0-9]+\.[A-Za-z0-9]{8}", name):
            continue
        job_id = name.split(".")[0]
        try:
            job = xyops(f"get_job/v1?id={job_id}")["job"]
        except Missing:
            continue
        if (job.get("id") == job_id and job.get("event") in MAC_EVENTS
                and job.get("final") is True and job.get("state") == "complete"
                and job.get("completed") and time.time() - job["completed"] >= 120):
            remove.append(name)
    if remove:
        for name in mac_workspaces(remove):
            print(f"Removed finished Mac CI workspace {name}", flush=True)


# ubuntu-main, the MacBook and mini-linux. Each keeps warm workspaces.
FLEET_WORKERS = ("smy69iw2hnk8rmmo", "smy69j4d5ozw958h", "smy6tmeqgb9ncsr2")
Closed = dict[str, dict[str, float]]
told: dict[str, tuple[Closed, str]] = {}  # What each fleet worker last heard, and the job that told it.


def closed_branches() -> Closed:
    """When the pull request of each branch last closed, unless another is open, by fleet's name for the repository."""
    closed = {}
    for repository in REPOSITORIES:
        in_use = {pull["head"]["ref"] for pull in open_pulls(repository)}
        branches: dict[str, float] = {}
        for pull in github(repository, "pulls?state=closed&sort=updated&direction=desc&per_page=100"):
            branch = pull["head"]["ref"]
            if (pull["head"]["repo"] or {}).get("full_name") == repository and branch not in in_use:
                at = calendar.timegm(time.strptime(pull["closed_at"], "%Y-%m-%dT%H:%M:%SZ"))
                branches[branch] = max(at, branches.get(branch, 0))
        closed[hashlib.sha256(repository.lower().encode()).hexdigest()] = branches
    return closed


def tell_fleet_worker(server: str, closed: Closed) -> None:
    """Send the closed branches, so that fleet-worker.py removes their workspaces. It keeps the
    list for those still in use. Send it again if the job that carried it did not pass."""
    heard, job_id = told.get(server, ({}, ""))
    if job_id:
        try:
            job = xyops(f"get_job/v1?id={job_id}")["job"]
        except Missing:
            job = {"final": True, "code": "abort"}
        if not job.get("final"):
            return
        if job.get("code") != 0:
            heard = {}
        told[server] = (heard, "")
    if all(branches.items() <= heard.get(repository, {}).items() for repository, branches in closed.items()):
        return
    job_id = xyops("run_event/v1", {"id": "fleetrun", "targets": [server], "label": "fleet clean-up",
                                    "input": {"data": {"clean": json.dumps(closed)}}})["id"]
    told[server] = (closed, job_id)


def reclaim_fleet_workspaces() -> None:
    closed = closed_branches()
    for server in FLEET_WORKERS:
        attempt(tell_fleet_worker, server, closed)


def reclaim_workspaces() -> None:
    attempt(reclaim_mac_workspaces)
    attempt(reclaim_fleet_workspaces)


def usual_seconds(event: str) -> int:
    """The median of the last ten passing runs, or 0. xyOps shows progress only if the job reports it."""
    asked, seconds = durations.get(event, (0.0, 0))
    if time.time() - asked > 3600:
        try:
            rows = xyops(f"search_jobs/v1?query=event:{event}%20tags:_success&limit=10&sort_by=completed&sort_dir=-1")["rows"]
            seconds = round(median([row["elapsed"] for row in rows if row["elapsed"] >= 10] or [0]))
        except Exception as error:  # Never hold up a job for its progress bar.
            print(f"No usual duration for {event}: {error}", file=sys.stderr, flush=True)
        durations[event] = (time.time(), seconds)
    return seconds


def find_releases() -> set[str]:
    """The repositories with an unfinished release that still needs the MacBook."""
    found = set()
    for repository, workflows in RELEASES.items():
        for workflow in workflows:
            for run in github(repository, f"actions/workflows/{workflow}/runs?per_page=10")["workflow_runs"]:
                if run["status"] == "completed" or run["event"] == "pull_request":
                    continue
                if workflow == "td-remote-t3-bazel.yml" and not run["head_branch"].startswith("v"):
                    continue
                if workflow == "fork-release.yml":  # It continues for long after its Mac build.
                    jobs = github(repository, f"actions/runs/{run['id']}/jobs?per_page=100")["jobs"]
                    mac = [job["status"] for job in jobs if "macbook-pro" in job["labels"]]
                    if mac and set(mac) == {"completed"}:
                        continue
                found.add(repository)
    return found


def make_room(jobs: dict[str, dict], save) -> None:
    """Stop the MacBook's other jobs for a release. They start again after it, because they count as stopped."""
    for row in xyops("get_active_jobs/v1?limit=100")["rows"]:
        job = jobs.get(row["id"])
        if row["event"] not in MAC_EVENTS or not job or job["done"]:
            continue
        detail = xyops(f"get_job/v1?id={row['id']}")["job"]
        testing = any("xyops-ci/jobs/" in (process.get("command") or "") for process in (detail.get("procs") or {}).values())
        if testing and usual_seconds(row["event"]) - (time.time() - detail["started"]) < NEARLY_DONE:
            continue
        xyops("abort_job/v1", {"id": row["id"]})
        job.update(done=True, stopped=True)
        save()
        print(f"{row['event']} {job['target']} {job['sha'][:10]} waits for a release", flush=True)


def put_releases_first(jobs: dict[str, dict], save) -> None:
    global releasing
    releasing = find_releases()
    if "ScriptedAlchemy/tracedecay" in releasing:  # heavy.sh holds T3's simulator tests while this file is fresh.
        subprocess.run([*MACBOOK, "touch ci-heavy/release"], capture_output=True, timeout=20)
    if releasing:
        make_room(jobs, save)


def relayed(repository: str, sha: str) -> bool:
    """Whether GitHub Actions already published a combined result for this commit."""
    context = REPOSITORIES[repository].get("relay_status")
    if context is None:
        return False
    statuses = github(repository, f"commits/{sha}/status?per_page=100")["statuses"]
    return any(status["context"] == context for status in statuses)


def report(repository: str, status: str, job: dict, state: str, description: str, *, relay: bool = True) -> None:
    if "scope" in job and job["target"].startswith("#"):
        status = f"{status} ({job['target']}, {job['scope']})"
    github(
        repository, f"statuses/{job['sha']}", state=state, context=status,
        description=description[:140], target_url=f"{XYOPS}/#Job?id={job['id']}",
    )
    config = REPOSITORIES[repository]
    dispatch = config.get("status_dispatch")
    if relay and dispatch and job["target"].startswith("#") and config["events"][job["event"]]["required"]:
        github(repository, "dispatches", event_type=dispatch, **{"client_payload[sha]": job["sha"]})


def fork_page(repository: str, recent: dict, sha: str, head_ref: str) -> list[dict]:
    """Share one page per turn, including the jobs GitHub hasn't started yet."""
    path = "actions/workflows/fork-ci.yml/runs?event=pull_request"
    if not recent:
        recent.update(github(repository, f"{path}&per_page=100"))
    rows = recent["workflow_runs"]
    same_head = [r for r in rows if r["head_sha"] == sha]
    if len(rows) == 100 and not any(r["head_branch"] == head_ref for r in same_head):
        return github(repository, f"{path}&head_sha={sha}&per_page=30")["workflow_runs"]
    return same_head


def fork_runs(repository: str, recent: dict, number: int, target: Target) -> list[dict]:
    same_head = fork_page(repository, recent, target.sha, target.head_ref)
    return sorted((r for r in same_head if r["head_sha"] == target.sha and r["head_branch"] == target.head_ref
                   and (r.get("head_repository") or {}).get("full_name") == repository
                   and any(p["number"] == number and p["base"]["ref"] == target.base and p["head"]["sha"] == target.sha
                           for p in r.get("pull_requests", []))), key=lambda r: r["id"], reverse=True)


def retire_fork_run(repository: str, job: dict, recent: dict) -> None:
    """A cancelled test can leave the always-running final gate ahead of a new revision."""
    run_id = job.get("hosted_run")
    if job.get("manual") or not (run_id or job.get("dispatched")):
        return
    for run in fork_page(repository, recent, job["sha"], job.get("head_ref", "")):
        if (run["status"] == "completed" or run["head_sha"] != job["sha"]
                or (run.get("head_repository") or {}).get("full_name") != repository):
            continue
        # Closed PRs lose their GitHub associations. Use the ID recorded by
        # fork_runs, or require the dedicated PR title and branch for a run
        # that was superseded before its first observation.
        if run["id"] != run_id and not (
                job.get("head_ref") and run["head_branch"] == job["head_ref"]
                and run["display_title"] == f"T3 Linux PR {job['target'][1:]}"):
            continue
        github(repository, f"actions/runs/{run['id']}/force-cancel", method="POST")
        print(f"Retired obsolete Fork CI {run['id']} for {job['target']}", flush=True)


def release_blocked_gates(repository: str, recent: dict, targets: dict, open_heads: set[str]) -> None:
    """A manual suite may precede the bridge and have no local job record."""
    runs = [r for r in recent.get("workflow_runs", [])
            if (r.get("head_repository") or {}).get("full_name") == repository]
    pending = {}
    for run in runs:
        if run["status"] != "pending":
            continue
        for pr in run.get("pull_requests", []):
            current = targets.get(f"#{pr['number']}")
            if current and (current.head_ref, current.sha, current.base) == (
                    run["head_branch"], run["head_sha"], pr["base"]["ref"]):
                pending[run["head_branch"]] = run["id"]
    for run in runs:
        if (run["status"] != "queued" or run["head_sha"] in open_heads
                or run["id"] >= pending.get(run["head_branch"], 0)):
            continue
        page = github(repository, f"actions/runs/{run['id']}/jobs?per_page=100")
        checks = page["jobs"]
        if len(checks) != page.get("total_count", len(checks)):
            continue
        unfinished = [(c["name"], c["status"]) for c in checks if c["status"] != "completed"]
        if unfinished == [("Fork Check", "queued")]:
            github(repository, f"actions/runs/{run['id']}/force-cancel", method="POST")
            print(f"Released stale Fork Check for run {run['id']}", flush=True)


def hosted_passed(run: dict, checks: list[dict]) -> bool:
    successful = {c["name"] for c in checks if c["conclusion"] == "success"}
    return run["conclusion"] == "success" and {"Checks and build", "Fork Check"} <= successful


def fork_ci(repository: str, job: dict, target: Target, save, recent: dict) -> None:
    """Hand one current revision to Fork CI. The label wakes GitHub, never authorizes a skip."""
    number = int(job["target"][1:])
    hosted = job["route"] == "github"
    if not job.get("route_time"):
        result = github(
            repository, f"statuses/{target.sha}", state="success",
            context=f"T3 Linux route (#{number}, {target.scope()})",
            description="GitHub hosted" if hosted else "xyOps passed",
            target_url=(f"https://github.com/{repository}/pull/{number}/checks"
                        if hosted else f"{XYOPS}/#Job?id={job['id']}"),
        )
        job["route_time"] = result["created_at"]
        save()

    # An ignored label creates a skipped run. The next real run owns the
    # result, even while GitHub has listed no jobs, or just the Changes job.
    matching = fork_runs(repository, recent, number, target)
    run = next((r for r in matching if r.get("conclusion") != "skipped"
                and (r.get("conclusion") != "cancelled" or job.get("dispatched"))
                and not (r["status"] == "completed" and r["created_at"] < job["route_time"]
                         and (job.get("retry") or r["display_title"] == f"T3 Linux PR {number}")
                         and r["id"] != job.get("hosted_run"))), None)
    if run:
        job["hosted_run"] = run["id"]
        job["manual"] = run["display_title"] != f"T3 Linux PR {number}"
        if run["status"] != "completed":
            return
        if hosted:
            checks = github(repository, f"actions/runs/{run['id']}/jobs?per_page=100")["jobs"]
            passed = hosted_passed(run, checks)
            status = REPOSITORIES[repository]["events"][job["event"]]["status"]
            report(repository, status, job, "success" if passed else "failure",
                   f"GitHub hosted Linux {'passed' if passed else 'failed'} (run {run['id']})")
            job["passed"] = passed
        job["done"] = True
        return

    label = "t3-linux-ready"
    if not job.get("dispatched"):
        # Re-arm once per revision. If the POST response was lost, an attached label
        # after this checkpoint means GitHub already received the event.
        pr = github(repository, f"pulls/{number}")
        if wanted(repository, "main", [pr], "").get(job["target"]) != target:
            return
        labels = f"issues/{number}/labels"
        attached = any(item["name"] == label for item in pr["labels"])
        if not job.get("armed"):
            if attached:
                github(repository, f"{labels}/{label}", method="DELETE")
                attached = False
            job["armed"] = True
            save()
        if not attached:
            github(repository, labels, **{"labels[]": label})
        job["dispatched"] = True
        save()
        print(f"Fork CI #{number} {target.sha[:10]} via {job['route']}", flush=True)


def settle(repository: str, status: str, job: dict) -> None:
    """Report a finished job once. GitHub is told before the job is marked done, so a crash repeats the report."""
    try:
        result = xyops(f"get_job/v1?id={job['id']}")["job"]
    except Missing:
        result = {"final": True, "code": "abort", "description": "xyOps no longer has this job"}
    if not result.get("final"):
        if job.get("pending_reported") is False:
            report(repository, status, job, "pending", "Waiting or running on the owner's machines")
            job["pending_reported"] = True
        return
    if job["event"] == "t3forklinux" and result.get("code") == "abort" and not result.get("server"):
        reason = result.get("description") or ""
        if "Maximum queue wait time exceeded" in reason or "queue is maxed out" in reason:
            # The conductor expired this job before dispatch. Never race a running job with an abort.
            report(repository, status, job, "pending", "Ubuntu busy. Waiting for GitHub-hosted Linux.")
            job["route"] = "github"
            return
    if result.get("code") == "abort" and "queue is maxed out" in (result.get("description") or ""):
        # The queue was full, so nothing ran. The commit is still waiting, and the next turn asks again.
        job.update(done=True, stopped=True, refused=True)
        return
    minutes = f"{round((result.get('elapsed') or 0) / 60)} min"
    if result.get("code") == 0:
        job["passed"] = True
        if job.get("draft"):
            report(repository, status, job, "pending", "Draft checks passed. Ready checks still required.")
        else:
            report(repository, status, job, "success", f"Passed in {minutes}")
    elif result.get("code") == "abort" and "elapsed time has exceeded" in (result.get("description") or ""):
        # A test that hangs would hang again, so this is a result. Other stopped jobs start again.
        report(repository, status, job, "failure", f"Reached its time limit after {minutes}. Open the log on the tailnet.")
    elif result.get("code") == "abort":
        report(repository, status, job, "error", f"Stopped: {result.get('description') or 'aborted'}")
        job["stopped"] = True
    else:
        report(repository, status, job, "failure", f"Failed after {minutes}. Open the log on the tailnet.")
    if job["event"] == "t3forklinux" and job.get("passed"):
        job["route"] = "local"
        return
    job["done"] = True


def turn(state: Path) -> None:
    jobs = json.loads(state.read_text()) if state.exists() else {}

    def save() -> None:
        kept = dict([item for item in jobs.items() if item[1]["done"]][-300:])
        kept.update({key: job for key, job in jobs.items() if not job["done"]})
        temporary = state.with_suffix(".new")
        temporary.write_text(json.dumps(kept))
        temporary.replace(state)

    # Someone fixed the machine or the job script, so the same commit deserves another run.
    retry = state.parent / "retry"
    for request in [] if retry.is_symlink() else retry.glob("*"):
        job = jobs.get(request.name, {})
        if job.get("done"):
            job["stopped"] = True
            save()
        request.unlink()

    attempt(put_releases_first, jobs, save)
    for repository, config in REPOSITORIES.items():
        attempt(reconcile_repository, repository, config, jobs, save)


def reconcile_repository(repository: str, config: dict, jobs: dict[str, dict], save) -> None:
    events = config["events"]
    branch = config["branch"]
    # Persist the original default base before reconciling retargeted PRs.
    unscoped = [job for job in jobs.values() if job["event"] in events and "base" not in job]
    if unscoped:
        for job in unscoped:
            job["base"] = branch if job["target"].startswith("#") else ""
        save()
    for job in jobs.values():
        if not job["done"] and not job.get("route") and job["event"] in events:
            attempt(settle, repository, events[job["event"]]["status"], job)
            save()
    pulls = open_pulls(repository)
    targets = wanted(repository, branch, pulls, github(repository, f"commits/{branch}")["sha"])
    for event, event_config in events.items():
        event_targets = {name: target for name, target in targets.items()
                         if not event_config.get("pull_metadata") or not target.head_ref.startswith("release-please--")}
        attempt(reconcile_event, repository, branch, event, event_config, event_targets, jobs, save,
                {p["head"]["sha"] for p in pulls})


def first_parents(commits: list[dict]) -> list[str]:
    """The commits that the branch itself had, newest first, without those that a merge brought in."""
    parents = {commit["sha"]: [parent["sha"] for parent in commit["parents"]] for commit in commits}
    chain = [commits[0]["sha"]]
    while (known := parents.get(chain[-1])):
        chain.append(known[0])
    return chain


def tell_pull_requests(repository: str, branch: str, status: str, jobs: dict[str, dict],
                       targets: dict[str, Target], save) -> None:
    """Show a failed default branch on every open pull request until it passes again.

    GitHub notifies nobody of a status on a merged commit. This one is never required, so it blocks no merge.
    """
    finished = [job for job in jobs.values() if job["target"] == branch and job["done"] and not job.get("stopped")]
    if not finished:
        return
    newest = finished[-1]
    told = {sha for job in finished for sha in job.get("told", ())}
    heads = {target.sha for name, target in targets.items() if name.startswith("#")}

    def tell(sha: str, state: str, description: str) -> None:
        github(repository, f"statuses/{sha}", state=state, context=f"{status} on {branch}",
               description=description, target_url=f"{XYOPS}/#Job?id={newest['id']}")

    if newest.get("passed"):
        for sha in sorted(told & heads):
            tell(sha, "success", f"{branch} passes again at {newest['sha'][:10]}")
        for job in finished:
            job.pop("told", None)
    else:
        for sha in sorted(heads - told):
            tell(sha, "failure", f"{branch} fails at {newest['sha'][:10]}. Fix it forward. This blocks no merge.")
            newest.setdefault("told", []).append(sha)
    save()


def reconcile_event(repository: str, branch: str, event: str, event_config: dict,
                    targets: dict[str, Target], jobs: dict[str, dict], save, open_heads: set[str]) -> None:
    status = event_config["status"]
    metadata = event_config.get("pull_metadata", False)
    patterns = event_config.get("pr_paths")
    if event_config.get("pull_requests_only") or (patterns and not event_config.get("check_default_branch")):
        targets = {name: target for name, target in targets.items() if name.startswith("#")}
    event_jobs = {key: job for key, job in jobs.items() if job["event"] == event}
    stop, start = plan(branch, targets, event_jobs, metadata=metadata,
                       cancel_superseded=event_config.get("cancel_superseded", True))

    launches = [(name, targets[name]) for name in start]
    if event_config.get("every_default_commit") and branch in targets:
        recorded = {job["sha"] for job in event_jobs.values()
                    if job["target"] == branch and not job.get("stopped")}
        if recorded:
            commits = first_parents(github(repository, f"commits?sha={branch}&per_page=100"))
            missed = list(takewhile(lambda sha: sha not in recorded, commits))[:20]
            launches = [item for item in launches if item[0] != branch]
            launches += [(branch, targets[branch]._replace(sha=sha)) for sha in reversed(missed)]

    if after := event_config.get("after"):
        passed = {(job["target"], job["sha"], job["base"]) for job in jobs.values()
                  if job["event"] == after and job.get("passed") and not job.get("stopped")
                  and not job.get("manual")}
        launches = [(name, target) for name, target in launches if (name, target.sha, target.base) in passed]

    if releasing and event in MAC_EVENTS:
        launches = []
    for events, most in AT_ONCE:
        if event in events and launches:
            # The rest wait for a later turn. A job that waits in xyOps would use up its time limit.
            running = sum(row["event"] in events and row["id"] not in stop
                          for row in xyops("get_active_jobs/v1?limit=100")["rows"])
            launches.sort(key=lambda item: not item[1].head_ref.startswith("release-please--"))
            launches = launches[:max(0, most - running)]

    def halt(job: dict) -> None:
        if not job.get("route"):
            xyops("abort_job/v1", {"id": job["id"]})
        job.update(done=True, stopped=True)
        save()
        if job["sha"] not in open_heads:
            if event == "t3forklinux":
                attempt(retire_fork_run, repository, job, recent)
            report(repository, status, job, "error", "Stopped: a newer commit replaced this one, or the pull request closed",
                   relay=False)

    recent = {}

    def launch(target: str, requested: Target) -> None:
        if patterns and target.startswith("#"):
            if event_config.get("skip_drafts") and requested.draft:
                return
            if event_config.get("pr_label") not in (None, *requested.labels):
                return
            paths = pull_paths(repository, int(target[1:]), requested.sha, requested.base_sha)
            if paths is not None and not matches_paths(paths, patterns):
                return
        params = requested.params(metadata)
        if event_config.get("verify_head_ref") and requested.base:
            params["head_ref"] = requested.head_ref
        sha = requested.sha
        if event == "t3forklinux":
            # Manual run-ci can arrive before the first bridge turn. Wait for
            # it even when only Changes exists. Remember its terminal result
            # so neither a pass nor a failure launches a duplicate suite.
            matching = fork_runs(repository, recent, int(target[1:]), requested)
            run = next((r for r in matching if r.get("conclusion") != "skipped"), None)
            if run and run["status"] != "completed":
                return
            retry = any(old["target"] == target and old["sha"] == sha and old.get("stopped")
                        and old["base"] == requested.base for old in event_jobs.values())
            if run and not retry and run["conclusion"] != "cancelled":
                checks = github(repository, f"actions/runs/{run['id']}/jobs?per_page=100")["jobs"]
                if any(c["name"] == "Checks and build" and c["conclusion"] != "skipped" for c in checks):
                    key = f"github-{run['id']}"
                    jobs[key] = {"id": key, "event": event, "target": target, "sha": sha,
                                 "base": requested.base, "done": True, "hosted_run": run["id"],
                                 "passed": hosted_passed(run, checks), "manual": True}
                    save()
                    return
        # xyOps drops undeclared params, but gives a script its input data as data_* variables.
        job_id = xyops("run_event/v1", {"id": event, "params": params,
                                        "input": {"data": {"expected": usual_seconds(event)}}})["id"]
        job = {"id": job_id, "event": event, "target": target, "sha": sha, "base": requested.base,
               "done": False, "pending_reported": False}
        if metadata:
            job.update(scope=requested.scope(), draft=requested.draft)
        earlier = any(old["event"] == event and old["sha"] == sha for old in jobs.values())
        request = ("event", "target", "sha", "scope")
        refused = next((key for key, old in jobs.items() if old.get("refused")
                        and all(old.get(name) == job.get(name) for name in request)), None)
        if event == "t3forklinux":
            job["head_ref"] = requested.head_ref
            if earlier:
                job["retry"] = True
        if refused:
            # Its pending status still stands. Repeating it every turn would reach
            # GitHub's limit of 1000 statuses for one commit and context.
            job["pending_reported"] = jobs.pop(refused)["pending_reported"]
        jobs[job_id] = job
        save()
        print(f"{repository} {event} {target} {sha[:10]} started {job_id}", flush=True)
        if job["pending_reported"]:
            return
        # A missing combined result blocks a merge as well as a pending one. Only an
        # earlier result for this commit has to be replaced.
        relay = event_config["required"] and (earlier or relayed(repository, sha))
        report(repository, status, job, "pending", "Waiting or running on the owner's machines", relay=relay)
        job["pending_reported"] = True
        save()

    for key in stop:
        attempt(halt, jobs[key])
    for key, job in event_jobs.items():
        if job["done"] or not job.get("route"):
            continue
        current = targets.get(job["target"])
        if not current or (current.sha, current.base) != (job["sha"], job["base"]):
            continue
        attempt(fork_ci, repository, job, current, save, recent)
        save()
    for target, requested in launches:
        attempt(launch, target, requested)
    if event == "t3forklinux":
        attempt(release_blocked_gates, repository, recent, targets, open_heads)
    if event_config.get("tell_pull_requests"):
        attempt(tell_pull_requests, repository, branch, status, event_jobs, targets, save)


def main() -> None:
    event_ids = [event for config in REPOSITORIES.values() for event in config["events"]]
    if len(event_ids) != len(set(event_ids)):
        raise ValueError("xyOps event IDs must be unique across repositories")
    HOME.mkdir(parents=True, exist_ok=True)
    cleanup = None
    next_cleanup = 0.0
    while True:
        # A cancelled job can miss its EXIT trap. Reclaim its disk even when no
        # new job can start, without blocking status updates on a large checkout.
        if time.monotonic() >= next_cleanup and (cleanup is None or not cleanup.is_alive()):
            cleanup = threading.Thread(target=reclaim_workspaces, daemon=True)
            cleanup.start()
            next_cleanup = time.monotonic() + 300
        try:
            turn(HOME / "bridge-state.json")
        except Exception as error:  # GitHub or the network is down. Try again.
            print(f"{time.strftime('%F %T')} {type(error).__name__}: {error}", file=sys.stderr, flush=True)
        if "--once" in sys.argv:
            return
        time.sleep(45)


if __name__ == "__main__":
    main()
