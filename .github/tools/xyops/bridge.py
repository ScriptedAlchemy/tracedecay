#!/usr/bin/env python3
"""Run xyOps jobs for the owner's pull requests and for tracked default branches.

xyOps is only on the tailnet, so GitHub cannot call it. This program asks GitHub
through `gh`, starts each configured job for new commits, stops superseded
jobs, and posts each result as a commit status. See README.md.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request
from functools import lru_cache
from pathlib import Path

OWNER_ID = 25274700
REPOSITORIES = {
    "ScriptedAlchemy/tracedecay": {
        "branch": "master",
        "events": {
            "t3linux": {"status": "xyOps / T3 Linux tests", "required": False},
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
            "tdpluginvalidation": {
                "status": "xyOps / Plugin validation", "required": False,
                "pr_paths": (
                    "plugin/**", "tests/fixtures/cursor-schemas/**", "scripts/check-agent-guidance.mjs",
                    "tests/agent_guidance_check_test.mjs", "package.json", "pnpm-lock.yaml",
                    ".github/workflows/plugin-validation.yml",
                ),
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
            "t3mobile": {
                "status": "xyOps / T3 mobile native checks",
                "required": False,
                "cancel_superseded": False,
            },
        },
    },
}
XYOPS = os.environ.get("XYOPS_URL", "http://100.125.144.4:5522")
HOME = Path(os.environ.get("XYOPS_BRIDGE_HOME", Path.home() / ".config/xyops"))


def wanted(repository: str, branch: str, pulls: list[dict], head: str) -> dict[str, tuple[str, str]]:
    """The commit to test for each target, and the branch it merges into. A fork's code never runs here."""
    targets = {branch: (head, "")}
    for pull in pulls:
        source = pull["head"]["repo"] or {}
        if pull["user"]["id"] == OWNER_ID and source.get("full_name") == repository:
            targets[f"#{pull['number']}"] = (pull["head"]["sha"], pull["base"]["ref"])
    return targets


def plan(branch: str, targets: dict[str, tuple[str, str]], jobs: dict[str, dict],
         cancel_superseded: bool = True) -> tuple[list[str], list[str]]:
    """Which jobs to stop, and which targets need a job.

    A job on the tracked branch is never replaced, so frequent merges cannot starve it.
    """
    stop = [
        key for key, job in jobs.items()
        if cancel_superseded and not job["done"] and job["target"] != branch
        and targets.get(job["target"], ("",))[0] != job["sha"]
    ]
    known = {(job["target"], job["sha"]) for key, job in jobs.items() if not job.get("stopped") and key not in stop}
    busy = {job["target"] for key, job in jobs.items() if not job["done"] and key not in stop}
    start = [name for name, (sha, _) in targets.items() if (name, sha) not in known and name not in busy]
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


def github(repository: str, path: str, **fields: str) -> object:
    global github_retry_at
    if time.time() < github_retry_at:
        raise RuntimeError(f"GitHub API rate limited until {time.ctime(github_retry_at)}")

    endpoint = f"repos/{repository}/{path}"
    command = ["gh", "api", "--include", endpoint]
    cacheable = not fields and "/files?" not in path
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
    result = json.loads(body)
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
    return any(
        path.startswith(pattern[:-2]) if pattern.endswith("/**") else path == pattern
        for path in paths for pattern in patterns
    )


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


def report(repository: str, status: str, job: dict, state: str, description: str) -> None:
    github(
        repository, f"statuses/{job['sha']}", state=state, context=status,
        description=description[:140], target_url=f"{XYOPS}/#Job?id={job['id']}",
    )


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
    minutes = f"{round((result.get('elapsed') or 0) / 60)} min"
    if result.get("code") == 0:
        report(repository, status, job, "success", f"Passed in {minutes}")
    elif result.get("code") == "abort":
        report(repository, status, job, "error", f"Stopped: {result.get('description') or 'aborted'}")
        job["stopped"] = True
    else:
        report(repository, status, job, "failure", f"Failed after {minutes}. Open the log on the tailnet.")
    job["done"] = True


def turn(state: Path) -> None:
    jobs = json.loads(state.read_text()) if state.exists() else {}

    def save() -> None:
        kept = dict([item for item in jobs.items() if item[1]["done"]][-300:])
        kept.update({key: job for key, job in jobs.items() if not job["done"]})
        temporary = state.with_suffix(".new")
        temporary.write_text(json.dumps(kept))
        temporary.replace(state)

    for repository, config in REPOSITORIES.items():
        attempt(reconcile_repository, repository, config, jobs, save)


def reconcile_repository(repository: str, config: dict, jobs: dict[str, dict], save) -> None:
    events = config["events"]
    for job in jobs.values():
        if not job["done"] and job["event"] in events:
            attempt(settle, repository, events[job["event"]]["status"], job)
            save()
    branch = config["branch"]
    pulls = open_pulls(repository)
    targets = wanted(repository, branch, pulls, github(repository, f"commits/{branch}")["sha"])
    eligible_pulls = {f"#{pull['number']}": pull for pull in pulls if f"#{pull['number']}" in targets}
    for event, event_config in events.items():
        attempt(reconcile_event, repository, branch, event, event_config, targets, eligible_pulls, jobs, save)


def reconcile_event(repository: str, branch: str, event: str, config: dict,
                    targets: dict[str, tuple[str, str]], pulls: dict[str, dict],
                    jobs: dict[str, dict], save) -> None:
    status = config["status"]
    patterns = config.get("pr_paths")
    if patterns or config.get("pull_requests_only"):
        targets = {target: commit for target, commit in targets.items() if target in pulls}
    stop, start = plan(branch, targets, {key: job for key, job in jobs.items() if job["event"] == event},
                       config.get("cancel_superseded", True))

    def halt(job: dict) -> None:
        xyops("abort_job/v1", {"id": job["id"]})
        job.update(done=True, stopped=True)
        save()
        if job["sha"] not in {sha for sha, _ in targets.values()}:
            report(repository, status, job, "error", "Stopped: a newer commit replaced this one, or the pull request closed")

    def launch(target: str) -> None:
        sha, base = targets[target]
        if patterns:
            pull = pulls[target]
            if config.get("skip_drafts") and pull.get("draft"):
                return
            paths = pull_paths(repository, pull["number"], sha, pull["base"]["sha"])
            if paths is not None and not matches_paths(paths, patterns):
                return
        params = {"ref": sha, "merge": base}
        job_id = xyops("run_event/v1", {"id": event, "params": params})["id"]
        job = {"id": job_id, "event": event, "target": target, "sha": sha, "done": False, "pending_reported": False}
        jobs[job_id] = job
        save()
        print(f"{repository} {event} {target} {sha[:10]} started {job_id}", flush=True)
        report(repository, status, job, "pending", "Waiting or running on the owner's machines")
        job["pending_reported"] = True
        save()

    for key in stop:
        attempt(halt, jobs[key])
    for target in start:
        attempt(launch, target)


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
