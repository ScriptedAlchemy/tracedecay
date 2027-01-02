#!/usr/bin/env python3
"""Bounded models of how the xyOps bridge shares machines, run on bridge.py itself.

Each model explores every state its world can reach. A world is the bridge's
state file, the jobs xyOps holds, and what GitHub reports. Its actions are the
bridge's own turn() and whatever the outside world may do between two turns.
Every reachable state must satisfy each rule of the model.

Each fault below changes the text of bridge.py in memory, never on disk, and
names the rule that must then fail. A rule that survives its fault proves
nothing. Run `python3 .github/tools/xyops/bridge-models.py`.
"""

from __future__ import annotations

import copy
import json
import sys
import tempfile
import types
from collections import deque
from pathlib import Path
from unittest.mock import patch

BRIDGE = Path(__file__).with_name("bridge.py")
TRACEDECAY = "ScriptedAlchemy/tracedecay"
T3CODE = "ScriptedAlchemy/t3code"
TIME_LIMIT = "Job elapsed time has exceeded maximum limit of 1 hour, 15 minutes."
USUAL_SECONDS = 1800  # A Mac test 1200 seconds in has less than NEARLY_DONE left, and one 300 seconds in more.
STAGES = (0, 300, 1200)  # Queued, testing, and nearly done.


def load(source: str) -> types.ModuleType:
    module = types.ModuleType("bridge")
    module.__file__ = str(BRIDGE)
    exec(compile(source, str(BRIDGE), "exec"), module.__dict__)
    return module


def pull(number: int, sha: str, repository: str, base: str, owner: int) -> dict:
    return {"number": number, "user": {"id": owner}, "base": {"ref": base, "sha": "base"},
            "head": {"sha": sha, "ref": f"topic-{sha}", "repo": {"full_name": repository}}}


class World:
    """GitHub and xyOps as one world. `state` is plain data, so equal worlds have equal keys."""

    def __init__(self, bridge: types.ModuleType, state: dict):
        self.bridge, self.state = bridge, state

    def github(self, repository: str, path: str, **_fields):
        if path.startswith("pulls?") or path == "pulls":
            return [pull(number, sha, repository, self.state["repositories"][repository]["branch"], self.bridge.OWNER_ID)
                    for number, sha in self.state["pulls"].get(repository, [])]
        if path.startswith("commits/"):
            return {"sha": "default-head"}
        if path.startswith("statuses/"):
            return {"created_at": "2026-12-01T00:00:00Z"}
        if "/status?" in path:
            return {"statuses": []}
        if path == "dispatches" or path.startswith("issues/"):
            return None
        if path.startswith("actions/workflows/fork-ci.yml/runs?"):
            return {"workflow_runs": []}
        if path.startswith("actions/workflows/release-beta.yml/runs?") and repository == TRACEDECAY:
            release = self.state.get("release", "none")
            if release == "none":
                return {"workflow_runs": []}
            return {"workflow_runs": [{"id": 1, "event": "workflow_dispatch", "head_branch": "master",
                                       "status": "completed" if release == "done" else "in_progress"}]}
        if path.startswith("actions/workflows/"):
            return {"workflow_runs": []}
        raise AssertionError(f"The model does not answer GitHub {repository} {path}")

    def xyops(self, call: str, body: dict | None = None):
        jobs = self.state["xyops"]
        if call.startswith("run_event"):
            key = f"j{self.state['launched'] + 1}"
            self.state["launched"] += 1
            jobs[key] = {"event": body["id"], "ref": body["params"]["ref"], "final": False, "elapsed": 0}
            return {"id": key}
        if call.startswith("get_active_jobs"):
            return {"rows": [{"id": key, "event": job["event"]} for key, job in sorted(jobs.items()) if not job["final"]]}
        if call.startswith("search_jobs"):
            return {"rows": [{"elapsed": USUAL_SECONDS}]}
        if call.startswith("abort_job"):
            jobs[body["id"]].update(final=True, code="abort", description="Aborted by the bridge")
            return {}
        if call.startswith("get_job"):
            key = call.split("=")[1]
            if key not in jobs:
                raise self.bridge.Missing(call)
            job = jobs[key]
            started = self.clock - job["elapsed"]
            procs = {"1": {"command": f"/Users/xyops-ci/jobs/{key}/job.sh"}} if job["elapsed"] else {}
            return {"job": {"id": key, "event": job["event"], "started": started, "procs": procs,
                            **{name: job[name] for name in ("final", "code", "description") if name in job}}}
        raise AssertionError(f"The model does not answer xyOps {call}")

    def turn(self) -> None:
        """One turn of the real bridge against this world."""
        bridge = self.bridge
        bridge.releasing = set()
        bridge.durations.clear()
        bridge.pull_paths.cache_clear()
        import time
        self.clock = time.time()
        with tempfile.TemporaryDirectory() as folder, \
                patch.object(bridge, "github", self.github), patch.object(bridge, "xyops", self.xyops), \
                patch.object(bridge, "REPOSITORIES", self.state["repositories"]), \
                patch.object(bridge, "print", lambda *_, **__: None, create=True), \
                patch.object(bridge.subprocess, "run", lambda *_, **__: None):
            path = Path(folder) / "state.json"
            path.write_text(json.dumps(self.state["bridge"]))
            bridge.turn(path)
            self.state["bridge"] = json.loads(path.read_text())


def explore(model, bridge: types.ModuleType) -> tuple[int, str | None]:
    """Every state the model reaches, and the first rule that fails, if any."""
    start = model.initial()
    seen = {json.dumps(start, sort_keys=True)}
    queue = deque([start])
    while queue:
        state = queue.popleft()
        for action in model.actions(state):
            following = copy.deepcopy(state)
            if action == "turn":
                before = copy.deepcopy(following)
                World(bridge, following).turn()
                model.after_turn(before, following)
            else:
                model.apply(following, action)
            for rule in model.rules:
                if not getattr(model, rule)(following):
                    return len(seen), f"{rule} after {action}"
            key = json.dumps(following, sort_keys=True)
            if key not in seen:
                seen.add(key)
                queue.append(following)
    return len(seen), None


def running(state: dict, events: set[str]) -> int:
    return sum(not job["final"] and job["event"] in events for job in state["xyops"].values())


class HeavyTurns:
    """TraceDecay and T3 Code share three places for heavy suites on one Linux machine.

    Three TraceDecay pull requests and two of T3 Code want them at once, and any
    test may pass, fail or hang until xyOps stops it at its time limit.
    """

    rules = ("atMostThreeRun", "tracedecayLeavesAPlace", "aTimedOutTestDoesNotStartAgain")

    def initial(self) -> dict:
        return {
            "repositories": {
                TRACEDECAY: {"branch": "master", "events": {
                    "t3linux": {"status": "T3 Linux", "required": False, "pull_requests_only": True}}},
                T3CODE: {"branch": "main", "events": {
                    "t3forklinux": {"status": "T3 Code CI", "required": False, "pull_requests_only": True}}},
            },
            "pulls": {TRACEDECAY: [[1, "td1"], [2, "td2"], [3, "td3"]], T3CODE: [[1, "t31"], [2, "t32"]]},
            "bridge": {}, "xyops": {}, "launched": 0, "timedOut": [], "reran": False,
        }

    def actions(self, state: dict):
        yield "turn"
        for key, job in sorted(state["xyops"].items()):
            if not job["final"]:
                yield from (("pass", key), ("fail", key), ("timeLimit", key))

    def apply(self, state: dict, action) -> None:
        kind, key = action
        job = state["xyops"][key]
        if kind == "pass":
            job.update(final=True, code=0)
        elif kind == "fail":
            job.update(final=True, code=1)
        else:
            job.update(final=True, code="abort", description=TIME_LIMIT)
            state["timedOut"].append([job["event"], job["ref"]])

    def after_turn(self, before: dict, after: dict) -> None:
        for key, job in after["xyops"].items():
            if key not in before["xyops"] and [job["event"], job["ref"]] in after["timedOut"]:
                after["reran"] = True

    def atMostThreeRun(self, state: dict) -> bool:
        return running(state, {"t3linux", "t3forklinux"}) <= 3

    def tracedecayLeavesAPlace(self, state: dict) -> bool:
        return running(state, {"t3linux"}) <= 2

    def aTimedOutTestDoesNotStartAgain(self, state: dict) -> bool:
        return not state["reran"]


class MacTurns:
    """A release and a pull request test share one Mac.

    The release waits for the Mac, then builds alone. The bridge acts between
    the test's steps, and a test that is nearly done may finish first.
    """

    rules = ("theReleaseBuildsAlone", "noTestStartsWhileTheBridgeSeesARelease", "onlyANearlyDoneTestOutlastsTheBridge",
             "aNearlyDoneTestFinishes",
             "aStoppedTestStartsAgainAfterTheRelease")

    def initial(self) -> dict:
        return {
            "repositories": {TRACEDECAY: {"branch": "master", "events": {
                "tdmac": {"status": "Mac", "required": False, "cancel_superseded": False, "pull_requests_only": True}}}},
            "pulls": {TRACEDECAY: [[1, "pr1"]]},
            "bridge": {}, "xyops": {}, "launched": 0, "release": "none",
            "startedDuringRelease": False, "overtaken": False, "nearlyDoneAborted": False, "abandoned": False,
        }

    def actions(self, state: dict):
        if state["launched"] <= 2:  # A stopped test starts once more, then the bound ends the model.
            yield "turn"
        if state["release"] == "none":
            yield "releaseArrives"
        if state["release"] == "waiting" and not running(state, {"tdmac"}):
            yield "releaseBuilds"  # The release waits for the machine.
        if state["release"] == "building":
            yield "releaseEnds"
        for key, job in sorted(state["xyops"].items()):
            if not job["final"]:
                yield ("progress", key) if job["elapsed"] != STAGES[-1] else ("pass", key)

    def apply(self, state: dict, action) -> None:
        if action == "releaseArrives":
            state["release"] = "waiting"
        elif action == "releaseBuilds":
            state["release"] = "building"
        elif action == "releaseEnds":
            state["release"] = "done"
        elif action[0] == "progress":
            job = state["xyops"][action[1]]
            job["elapsed"] = STAGES[STAGES.index(job["elapsed"]) + 1]
        else:
            state["xyops"][action[1]].update(final=True, code=0)

    def after_turn(self, before: dict, after: dict) -> None:
        unfinished = before["release"] in ("waiting", "building")
        for key, job in after["xyops"].items():
            if key not in before["xyops"] and unfinished:
                after["startedDuringRelease"] = True
            old = before["xyops"].get(key)
            if old and not old["final"] and old["elapsed"] == STAGES[-1] and job.get("description") == "Aborted by the bridge":
                after["nearlyDoneAborted"] = True
            if unfinished and not job["final"] and job["elapsed"] != STAGES[-1]:
                after["overtaken"] = True
        if before["release"] == "done":
            jobs = [job for job in after["bridge"].values() if job["target"] == "#1"]
            if jobs and all(job["done"] and not job.get("passed") for job in jobs):
                after["abandoned"] = True

    def theReleaseBuildsAlone(self, state: dict) -> bool:
        return state["release"] != "building" or not running(state, {"tdmac"})

    def noTestStartsWhileTheBridgeSeesARelease(self, state: dict) -> bool:
        return not state["startedDuringRelease"]

    def onlyANearlyDoneTestOutlastsTheBridge(self, state: dict) -> bool:
        return not state["overtaken"]

    def aNearlyDoneTestFinishes(self, state: dict) -> bool:
        return not state["nearlyDoneAborted"]

    def aStoppedTestStartsAgainAfterTheRelease(self, state: dict) -> bool:
        return not state["abandoned"]


MODELS = {"heavyTurns": HeavyTurns(), "macTurns": MacTurns()}

FAULTS = [
    ("heavyTurns", "T3 Code and TraceDecay may take four places",
     '(({"t3linux", "t3forklinux"}, 3),', '(({"t3linux", "t3forklinux"}, 4),', "atMostThreeRun"),
    ("heavyTurns", "TraceDecay may take every place",
     '({"t3linux"}, 2),', '({"t3linux"}, 3),', "tracedecayLeavesAPlace"),
    ("heavyTurns", "a busy machine does not hold back new tests",
     "launches = launches[:max(0, most - running)]", "launches = launches", "atMostThreeRun"),
    ("heavyTurns", "a test that reached its time limit counts as stopped",
     '''        report(repository, status, job, "failure", f"Reached its time limit after {minutes}. Open the log on the tailnet.")''',
     '''        report(repository, status, job, "failure", f"Reached its time limit after {minutes}. Open the log on the tailnet.")
        job["stopped"] = True''', "aTimedOutTestDoesNotStartAgain"),
    ("macTurns", "the bridge starts Mac tests during a release",
     "    if releasing and event in MAC_EVENTS:\n        launches = []\n", "", "noTestStartsWhileTheBridgeSeesARelease"),
    ("macTurns", "the bridge leaves running tests to a release",
     "    if releasing:\n        make_room(jobs, save)", "    pass", "onlyANearlyDoneTestOutlastsTheBridge"),
    ("macTurns", "a nearly done test is stopped too",
     "        if testing and usual_seconds(row[\"event\"]) - (time.time() - detail[\"started\"]) < NEARLY_DONE:\n            continue\n",
     "", "aNearlyDoneTestFinishes"),
    ("macTurns", "a test stopped for a release counts as finished",
     "        job.update(done=True, stopped=True)\n        save()\n        print(f\"{row['event']}",
     "        job.update(done=True)\n        save()\n        print(f\"{row['event']}", "aStoppedTestStartsAgainAfterTheRelease"),
]


def main() -> int:
    source = BRIDGE.read_text()
    failed = False
    for name, model in MODELS.items():
        states, violation = explore(model, load(source))
        problems = [f"the model itself fails: {violation}"] if violation else []
        if states <= 2:
            problems.append(f"explores only {states} states, so its actions never ran")
        faults = [fault for fault in FAULTS if fault[0] == name]
        caught = 0
        for _, title, find, replace, breaks in faults:
            if source.count(find) != 1:
                problems.append(f'fault "{title}": `find` occurs {source.count(find)} times in bridge.py, not exactly once')
                continue
            _, found = explore(model, load(source.replace(find, replace)))
            if found and found.split(" after ")[0] == breaks:
                caught += 1
            else:
                problems.append(f'fault "{title}": expected {breaks} to fail, got {found or "no failure"}')
        if not faults:
            problems.append("lists no faults")
        failed |= bool(problems)
        print("\n".join([f"{'FAIL' if problems else 'ok  '} {name}: {states} states, {caught}/{len(faults)} faults caught",
                         *(f"       {problem}" for problem in problems)]), flush=True)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
