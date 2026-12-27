#!/usr/bin/env python3
"""Run TraceDecay's xyOps jobs for the owner's pull requests and for master.

xyOps is only on the tailnet, so GitHub cannot call it. This program asks GitHub
through `gh`, starts one job per new commit, stops jobs that a newer commit
replaced, and posts each result as a commit status. See README.md.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

REPOSITORY = "ScriptedAlchemy/tracedecay"
OWNER_ID = 25274700
EVENTS = {"t3linux": "xyOps / T3 Linux tests"}
XYOPS = os.environ.get("XYOPS_URL", "http://100.125.144.4:5522")
HOME = Path(os.environ.get("XYOPS_BRIDGE_HOME", Path.home() / ".config/xyops"))


def wanted(pulls: list[dict], master: str) -> dict[str, tuple[str, str]]:
    """The commit to test for each target, and the branch it merges into. A fork's code never runs here."""
    targets = {"master": (master, "")}
    for pull in pulls:
        repository = pull["head"]["repo"] or {}
        if pull["user"]["id"] == OWNER_ID and repository.get("full_name") == REPOSITORY:
            targets[f"#{pull['number']}"] = (pull["head"]["sha"], pull["base"]["ref"])
    return targets


def plan(targets: dict[str, tuple[str, str]], jobs: dict[str, dict]) -> tuple[list[str], list[str]]:
    """Which jobs to stop, and which targets need a job.

    A job on master is never replaced, so frequent merges cannot starve it.
    """
    stop = [
        key for key, job in jobs.items()
        if not job["done"] and job["target"] != "master" and targets.get(job["target"], ("",))[0] != job["sha"]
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


def github(path: str, *flags: str, **fields: str) -> object:
    command = ["gh", "api", f"repos/{REPOSITORY}/{path}", *flags]
    for name, value in fields.items():
        command += ["-f", f"{name}={value}"]
    done = subprocess.run(command, capture_output=True, text=True, timeout=60)
    if done.returncode:
        raise RuntimeError(f"gh api {path}: {done.stderr.strip()[:200]}")
    return json.loads(done.stdout)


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


def report(job: dict, state: str, description: str) -> None:
    github(
        f"statuses/{job['sha']}", state=state, context=EVENTS[job["event"]],
        description=description[:140], target_url=f"{XYOPS}/#Job?id={job['id']}",
    )


def settle(job: dict) -> None:
    """Report a finished job once. GitHub is told before the job is marked done, so a crash repeats the report."""
    try:
        result = xyops(f"get_job/v1?id={job['id']}")["job"]
    except Missing:
        result = {"final": True, "code": "abort", "description": "xyOps no longer has this job"}
    if not result.get("final"):
        return
    minutes = f"{round((result.get('elapsed') or 0) / 60)} min"
    if result.get("code") == 0:
        report(job, "success", f"Passed in {minutes}")
    elif result.get("code") == "abort":
        report(job, "error", f"Stopped: {result.get('description') or 'aborted'}")
        job["stopped"] = True
    else:
        report(job, "failure", f"Failed after {minutes}. Open the log on the tailnet.")
    job["done"] = True


def turn(state: Path) -> None:
    jobs = json.loads(state.read_text()) if state.exists() else {}

    def save() -> None:
        kept = dict([item for item in jobs.items() if item[1]["done"]][-300:])
        kept.update({key: job for key, job in jobs.items() if not job["done"]})
        temporary = state.with_suffix(".new")
        temporary.write_text(json.dumps(kept))
        temporary.replace(state)

    for job in [job for job in jobs.values() if not job["done"]]:
        attempt(settle, job)
        save()
    pages = github("pulls?state=open&per_page=100", "--paginate", "--slurp")
    targets = wanted([pull for page in pages for pull in page], github("commits/master")["sha"])
    stop, start = plan(targets, jobs)

    def halt(job: dict) -> None:
        xyops("abort_job/v1", {"id": job["id"]})
        job.update(done=True, stopped=True)
        save()
        if job["sha"] not in {sha for sha, _ in targets.values()}:
            report(job, "error", "Stopped: a newer commit replaced this one, or the pull request closed")

    def launch(target: str) -> None:
        sha, base = targets[target]
        for event in EVENTS:
            params = {"ref": sha, "merge": base}
            job = {"event": event, "target": target, "sha": sha, "done": False}
            job["id"] = xyops("run_event/v1", {"id": event, "params": params})["id"]
            jobs[job["id"]] = job
            save()
            print(f"{target} {sha[:10]} started {job['id']}", flush=True)
            report(job, "pending", "Waiting or running on the owner's machines")

    for key in stop:
        attempt(halt, jobs[key])
    for target in start:
        attempt(launch, target)


def main() -> None:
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
