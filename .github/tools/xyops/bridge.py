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


def wanted(pulls: list[dict], master: str) -> dict[str, str]:
    """The commit to test for each target. A fork's code never runs on these machines."""
    targets = {"master": master}
    for pull in pulls:
        repository = pull["head"]["repo"] or {}
        if pull["user"]["id"] == OWNER_ID and repository.get("full_name") == REPOSITORY and not pull["draft"]:
            targets[f"#{pull['number']}"] = pull["head"]["sha"]
    return targets


def plan(targets: dict[str, str], jobs: dict[str, dict]) -> tuple[list[str], list[tuple[str, str]]]:
    """Which jobs to stop, and which (target, commit) pairs to start.

    A job on master is never replaced, so frequent merges cannot starve it.
    """
    stop = [
        key for key, job in jobs.items()
        if not job["done"] and job["target"] != "master" and targets.get(job["target"]) != job["sha"]
    ]
    known = {(job["target"], job["sha"]) for job in jobs.values()}
    busy = {job["target"] for key, job in jobs.items() if not job["done"] and key not in stop}
    start = [pair for pair in targets.items() if pair not in known and pair[0] not in busy]
    return stop, start


def github(path: str, **fields: str) -> object:
    command = ["gh", "api", f"repos/{REPOSITORY}/{path}"]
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
    result = xyops(f"get_job/v1?id={job['id']}")["job"]
    if not result.get("final"):
        return
    minutes = f"{round((result.get('elapsed') or 0) / 60)} min"
    if result.get("code") == 0:
        report(job, "success", f"Passed in {minutes}")
    elif result.get("code") == "abort":
        report(job, "error", f"Stopped: {result.get('description') or 'aborted'}")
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
        settle(job)
        save()
    pulls = github("pulls?state=open&per_page=100")
    stop, start = plan(wanted(pulls, github("commits/master")["sha"]), jobs)
    for key in stop:
        xyops("abort_job/v1", {"id": jobs[key]["id"]})
        report(jobs[key], "error", "Stopped: a newer commit replaced this one, or the pull request closed")
        jobs[key]["done"] = True
        save()
    for target, sha in start:
        for event in EVENTS:
            params = {"ref": sha, "merge": "" if target == "master" else "master"}
            job = {"event": event, "target": target, "sha": sha, "done": False}
            job["id"] = xyops("run_event/v1", {"id": event, "params": params})["id"]
            jobs[job["id"]] = job
            save()
            print(f"{target} {sha[:10]} started {job['id']}", flush=True)
            report(job, "pending", "Waiting or running on the owner's machines")


def main() -> None:
    HOME.mkdir(parents=True, exist_ok=True)
    while True:
        try:
            turn(HOME / "bridge-state.json")
        except Exception as error:  # One bad answer must not end the service.
            print(f"{time.strftime('%F %T')} {type(error).__name__}: {error}", file=sys.stderr, flush=True)
        if "--once" in sys.argv:
            return
        time.sleep(45)


if __name__ == "__main__":
    main()
