#!/usr/bin/env python3
"""Run xyOps jobs for the owner's pull requests and for tracked default branches.

xyOps is only on the tailnet, so GitHub cannot call it. This program asks GitHub
through `gh`, starts each configured job for new commits, stops superseded
jobs, and posts each result as a commit status. See README.md.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.request
from fnmatch import fnmatchcase
from functools import lru_cache
from itertools import takewhile
from pathlib import Path, PurePosixPath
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
            "t3linux": {"status": "xyOps / T3 Linux tests", "required": False},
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
                    "crates/tracedecay-engine-node/**",
                    "crates/tracedecay-memory-ranking/**",
                    "crates/tracedecay-process-resources/**",
                    "crates/tracedecay-code-index/**",
                    "crates/tracedecay-code-extraction/**",
                    "dashboard/src/workspaces/agents/**",
                    "dashboard/scripts/bramblewick-*/**",
                    "dashboard/package.json",
                    "plugin/t3/**",
                    "MODULE.bazel*",
                    "Cargo.*",
                    ".bazel*",
                    "rust-toolchain.toml",
                    "package.json",
                    "pnpm-*.yaml",
                ),
            },
            "tdhermeticevals": {
                "status": "xyOps / Hermetic evaluation regressions", "required": False,
                "pr_paths": (
                    "evals/agent_adoption/**", "scripts/lib/portable_process.py", ".github/workflows/hermetic-evals.yml",
                ),
            },
            "tdbramblewickterrain": {
                "status": "xyOps / Terrain, shoreline and map in Chromium", "required": False,
                "pr_paths": (
                    ".github/workflows/bramblewick-terrain.yml",
                    "dashboard/e2e/terrain/**",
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
                    ".cargo/**",
                    ".release-please-manifest.json",
                    "BUILD.bazel",
                    "MODULE.bazel",
                    "MODULE.bazel.lock",
                    "Cargo.toml",
                    "Cargo.lock",
                    "rust-toolchain.toml",
                    "crates/**",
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
                    "tests/agent_guidance_check_test.mjs", "package.json", "pnpm-lock.yaml",
                    ".github/workflows/plugin-validation.yml",
                ),
            },
            "tdlinuxci": {
                "status": "xyOps / TraceDecay Linux CI",
                "required": True,
                "pull_metadata": True,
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
                # Fork CI's iOS gate sets this label and removes it when it ends. Linux overflow can add
                # run-ci by itself, so that label must not start a simulator run.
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
        # Jobs started before the bridge recorded a base count for the current one.
        target = targets.get(job["target"])
        return (job["sha"], job.get("base", target.base if target else ""))

    stop = [
        key for key, job in jobs.items()
        if cancel_superseded and not job["done"] and job["target"] != branch
        and (job["target"] not in targets or request(targets[job["target"]]) != recorded(job))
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


def fork_ci(repository: str, job: dict, target: Target, save) -> None:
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

    # A PR's merge ref can still carry the pre-overflow workflow. Reuse a real
    # run for this exact PR before touching any labels or opening another matrix.
    run = None
    if hosted:
        rows = github(repository, f"actions/workflows/fork-ci.yml/runs?event=pull_request&head_sha={target.sha}&per_page=30")
        matching = [r for r in rows["workflow_runs"]
                    if r["head_sha"] == target.sha and r["head_branch"] == target.head_ref
                    and (r.get("head_repository") or {}).get("full_name") == repository
                    and any(p["number"] == number and p["base"]["ref"] == target.base and p["head"]["sha"] == target.sha
                            for p in r.get("pull_requests", []))]
        run = next((r for r in matching if r["display_title"] == f"T3 Linux PR {number}"
                    and r["created_at"] >= job["route_time"]), None)
        if not run:
            # Older hosted runs used the PR title. Ignored label events and
            # workflows which skip Linux are not proof of a hosted run.
            for candidate in matching:
                if candidate.get("conclusion") in ("skipped", "cancelled"):
                    continue
                if candidate.get("display_title") == f"T3 Linux PR {number}":
                    continue
                if candidate.get("status") == "completed" and candidate.get("id") != job.get("hosted_run"):
                    if job.get("retry") and candidate["created_at"] < job["route_time"]:
                        continue
                checks = github(repository, f"actions/runs/{candidate['id']}/jobs?per_page=100")["jobs"]
                if any(c["name"] == "Checks and build" and c.get("conclusion") != "skipped" for c in checks):
                    run = candidate
                    break
            if not run and not job.get("legacy") and job.get("dispatched") and any(
                    r.get("conclusion") == "skipped" and r["created_at"] >= job["route_time"]
                    for r in matching):
                # Only the old workflow ignores our dedicated label. Its
                # existing run-ci trigger is the only way to start Fork Check.
                job.update(legacy=True, dispatched=False, armed=False)
                save()
        if run:
            job.update(dispatched=True, hosted_run=run["id"])

    label = "run-ci" if job.get("legacy") else "t3-linux-ready"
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
        if not hosted:
            job["done"] = True
        return

    if not hosted:
        job["done"] = True
        return
    # The route is not a test result. Only mirror the new run of the exact workflow,
    # repository, PR and head, and require its final gate to have actually passed.
    if not run or run["status"] != "completed":
        return
    checks = github(repository, f"actions/runs/{run['id']}/jobs?per_page=100")["jobs"]
    passed = run["conclusion"] == "success" and any(
        c["name"] == "Fork Check" and c["conclusion"] == "success" for c in checks)
    status = REPOSITORIES[repository]["events"][job["event"]]["status"]
    report(repository, status, job, "success" if passed else "failure",
           f"GitHub hosted Linux {'passed' if passed else 'failed'} (run {run['id']})")
    job.update(done=True, passed=passed)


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
    for request in state.parent.glob("retry/*"):
        job = jobs.get(request.name, {})
        if job.get("done"):
            job["stopped"] = True
            save()
        request.unlink()

    for repository, config in REPOSITORIES.items():
        attempt(reconcile_repository, repository, config, jobs, save)


def reconcile_repository(repository: str, config: dict, jobs: dict[str, dict], save) -> None:
    events = config["events"]
    for job in jobs.values():
        if not job["done"] and not job.get("route") and job["event"] in events:
            attempt(settle, repository, events[job["event"]]["status"], job)
            save()
    branch = config["branch"]
    pulls = open_pulls(repository)
    targets = wanted(repository, branch, pulls, github(repository, f"commits/{branch}")["sha"])
    for event, event_config in events.items():
        event_targets = {name: target for name, target in targets.items()
                         if not event_config.get("pull_metadata") or not target.head_ref.startswith("release-please--")}
        attempt(reconcile_event, repository, branch, event, event_config, event_targets, jobs, save)


def reconcile_event(repository: str, branch: str, event: str, event_config: dict,
                    targets: dict[str, Target], jobs: dict[str, dict], save) -> None:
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
            commits = [commit["sha"] for commit in github(repository, f"commits?sha={branch}&per_page=20")]
            missed = list(takewhile(lambda sha: sha not in recorded, commits))
            launches = [item for item in launches if item[0] != branch]
            launches += [(branch, targets[branch]._replace(sha=sha)) for sha in reversed(missed)]

    if after := event_config.get("after"):
        passed = {(job["target"], job["sha"], job.get("base")) for job in jobs.values()
                  if job["event"] == after and job.get("passed")}
        launches = [(name, target) for name, target in launches if (name, target.sha, target.base) in passed]

    def halt(job: dict) -> None:
        if not job.get("route"):
            xyops("abort_job/v1", {"id": job["id"]})
        job.update(done=True, stopped=True)
        save()
        if job["sha"] not in {target.sha for target in targets.values()}:
            report(repository, status, job, "error", "Stopped: a newer commit replaced this one, or the pull request closed",
                   relay=False)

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
        job_id = xyops("run_event/v1", {"id": event, "params": params})["id"]
        job = {"id": job_id, "event": event, "target": target, "sha": sha, "base": requested.base,
               "done": False, "pending_reported": False}
        if metadata:
            job.update(scope=requested.scope(), draft=requested.draft)
        earlier = any(old["event"] == event and old["sha"] == sha for old in jobs.values())
        request = ("event", "target", "sha", "scope")
        refused = next((key for key, old in jobs.items() if old.get("refused")
                        and all(old.get(name) == job.get(name) for name in request)), None)
        if event == "t3forklinux" and earlier:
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
        if key not in stop and job.get("route") and not job["done"]:
            attempt(fork_ci, repository, job, targets[job["target"]], save)
            save()
    for target, requested in launches:
        attempt(launch, target, requested)


def main() -> None:
    event_ids = [event for config in REPOSITORIES.values() for event in config["events"]]
    if len(event_ids) != len(set(event_ids)):
        raise ValueError("xyOps event IDs must be unique across repositories")
    HOME.mkdir(parents=True, exist_ok=True)
    while True:
        try:
            turn(HOME / "bridge-state.json")
        except Exception as error:  # GitHub or the network is down. Try again.
            print(f"{time.strftime('%F %T')} {type(error).__name__}: {error}", file=sys.stderr, flush=True)
        if "--once" in sys.argv:
            return
        time.sleep(45)


if __name__ == "__main__":
    main()
