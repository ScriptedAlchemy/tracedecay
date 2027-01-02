#!/usr/bin/env python3
"""Bounded models of how fleet jobs and clean-ups share one machine, run on fleet-worker.py itself.

Each actor is a thread that runs the worker's own workspace() or clean(). Folders and locks are
kept in memory, because the model visits thousands of orders. test-fleet.py uses real ones. An
actor stops before each step that others can observe, and the model chooses who goes next, so it
reaches every order of those steps. It may also kill one actor at any step, as SIGKILL would: its
locks open and none of its code runs again.

Every state must keep the workspaces that jobs use. Every ending must be clean. If an actor was
killed, one more clean-up, as the schedule starts it, must finish the work.

Each fault changes the text of fleet-worker.py in memory, never on disk, and names the rule that
must then fail. A rule that survives its fault proves nothing. Run
`python3 .github/tools/xyops/fleet-models.py`, or add the name of one model.
"""

from __future__ import annotations

import sys
import threading
import types
from pathlib import Path, PurePosixPath
from unittest.mock import patch

WORKER = Path(__file__).with_name("fleet-worker.py")


class Killed(BaseException):
    """Unwinds the thread of an actor that no longer exists."""


def load(source: str) -> types.ModuleType:
    module = types.ModuleType("fleet_worker")
    module.__file__ = str(WORKER)
    exec(compile(source, str(WORKER), "exec"), module.__dict__)
    return module


class Folder(PurePosixPath):
    """What the worker uses of pathlib.Path, on a disk in memory. `disk` maps each folder to its time and files."""

    disk: dict = {}

    def mkdir(self, **_):
        self.disk.setdefault(self, [0, set()])

    def iterdir(self):
        return [path for path in self.disk if path.parent == self]

    def is_dir(self):
        return self in self.disk

    def stat(self):
        return types.SimpleNamespace(st_mtime=self.disk[self][0])

    def read_text(self):
        raise FileNotFoundError(self)

    def rename(self, target):
        if self not in self.disk:
            raise FileNotFoundError(self)
        self.disk[target] = self.disk.pop(self)


class Actor:
    def __init__(self, run: "Run", name: str, work):
        self.run, self.name, self.work = run, name, work
        self.turn, self.paused = threading.Lock(), threading.Lock()
        self.step, self.waits_for, self.slot, self.locks = "start", None, None, {}
        self.done = self.killed = False
        self.turn.acquire()
        self.paused.acquire()
        self.thread = threading.Thread(target=self.main, daemon=True)
        self.thread.start()

    def main(self):
        self.turn.acquire()
        try:
            if not self.killed:
                self.work(self)
        except Killed:
            pass
        except Exception as error:
            if not self.killed:
                self.run.errors.append(f"{self.name}: {error!r}")
        self.done = True
        self.paused.release()

    def pause(self, step: str, waits_for: Folder | None = None):
        """Stop before a step that other actors can observe, until the model lets this actor go on."""
        if self.killed:
            raise Killed
        self.step, self.waits_for = step, waits_for
        self.paused.release()
        self.turn.acquire()
        if self.killed:
            raise Killed

    def advance(self):
        self.turn.release()
        self.paused.acquire()

    def kill(self):
        self.locks.clear()
        self.killed, self.slot = True, None
        self.advance()


class Lease:
    """A lock file that an actor holds until it closes it or is killed."""

    def __init__(self, actor: Actor, path: Folder, shared: bool):
        self.actor = actor
        actor.locks[self] = (path, shared)

    def close(self):
        if self.actor.locks.get(self) == (ROOT / "cleanup.lock", False):
            self.actor.pause("unlock cleanup.lock")  # It has made its last check, and others still wait.
        self.actor.locks.pop(self, None)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


ROOT = Folder("/account/.cache/fleet")


class Run:
    """One order of steps on one machine."""

    def __init__(self, model, worker: types.ModuleType):
        self.model, self.worker, self.kills, self.clock = model, worker, 0, 10
        self.errors: list[str] = []
        self.actors: list[Actor] = []
        self.by_thread = threading.local()
        Folder.disk = {}
        vars(worker).update(
            ROOT=ROOT, WORKSPACES=ROOT / "workspaces", Path=Folder, lock=self.lock, delete=self.delete,
            free_space=self.free_space, measure=self.sizes, clean_in_background=self.clean_in_background,
            prune_temporary_files=lambda: None, shortage=str, move=self.move_folder, print=lambda *_, **__: None,
            os=types.SimpleNamespace(utime=self.touch), subprocess=types.SimpleNamespace(run=lambda *_, **__: None),
            tempfile=types.SimpleNamespace(mkdtemp=self.mkdtemp), time=types.SimpleNamespace(time=lambda: 100),
            WARM_WORKSPACES=1, GIB=1, MAX_AGE=10**9, **model.limits)
        worker.make_folders()
        for at, name in enumerate(model.warm):
            Folder.disk[ROOT / "workspaces" / name] = [at, {"content"}]
        for name in model.retired:
            Folder.disk[ROOT / "retired" / name] = [0, {"content"}]
        for name, repo in model.jobs.items():
            self.start(name, lambda actor, repo=repo: self.job(actor, repo))
        for name in model.cleaners:
            self.start(name, lambda _: worker.clean())

    def start(self, name: str, work) -> None:
        def begin(actor):
            self.by_thread.actor = actor
            work(actor)

        self.actors.append(Actor(self, name, begin))

    # What the worker calls. Each stops before the step that others can observe.

    def lock(self, path: Folder, wait: bool = True, shared: bool = False):
        actor = self.by_thread.actor
        if wait and path.parent == ROOT:
            actor.pause(f"lock {path.name}", path)
        if any(held == path and not (shared and other) for each in self.actors for held, other in each.locks.values()):
            if wait:
                raise AssertionError(f"{actor.name} went on without {path}")
            return None
        return Lease(actor, path, shared)

    def move_folder(self, source: Folder, target: Folder) -> None:
        self.by_thread.actor.pause("move a folder")
        source.rename(target)

    def delete(self, folder: Folder) -> None:
        actor = self.by_thread.actor
        actor.pause("delete the content")
        Folder.disk[folder][1].clear()
        if self.model.kills:  # Only a kill can come between.
            actor.pause("delete the folder")
        del Folder.disk[folder]

    def mkdtemp(self, prefix: str, dir: Folder) -> Folder:
        slot = dir / f"{prefix}{self.by_thread.actor.name:_<8}"
        Folder.disk[slot] = [0, set()]
        return slot

    def touch(self, folder: Folder) -> None:
        if folder in Folder.disk:  # A rule reports the loss.
            self.clock += 1
            Folder.disk[folder][0] = self.clock

    def clean_in_background(self) -> None:
        self.start(f"clean after {self.by_thread.actor.name}", lambda _: self.worker.clean())

    def sizes(self) -> dict:
        return {ROOT: self.used()}

    def used(self) -> int:
        return sum("content" in files for _, files in Folder.disk.values())

    def free_space(self) -> int:
        return self.model.disk - self.used()

    def job(self, actor: Actor, repo: str) -> None:
        try:
            with self.worker.workspace(repo, False) as slot:
                actor.slot = slot
                Folder.disk.get(slot, [0, set()])[1].update({"content", actor.name})
                actor.pause("run the command")
                actor.slot = None
        except self.worker.WorkerError:
            if not self.model.may_refuse:
                raise

    # What the model does.

    def ready(self) -> list[Actor]:
        held = {path for actor in self.actors for path, _ in actor.locks.values()}
        return [actor for actor in self.actors if not actor.done and actor.waits_for not in held]

    def moves(self) -> list[tuple[str, str]]:
        ready = self.ready()
        steps = [("step", actor.name) for actor in ready]
        if self.model.kills > self.kills:
            steps += [("kill", actor.name) for actor in self.actors if not actor.done and actor.step != "start"]
        return steps

    def move(self, move: tuple[str, str]) -> None:
        kind, name = move
        actor = next(actor for actor in self.actors if actor.name == name)
        if kind == "kill":
            self.kills += 1
            actor.kill()
        else:
            actor.waits_for = None
            actor.advance()

    def state(self) -> tuple:
        folders = sorted(Folder.disk.items(), key=lambda item: (item[1][0], item[0]))  # Only the order of times counts.
        return (
            tuple((str(path).split(".")[1], path.name.split(".")[0], tuple(sorted(files))) for path, (_, files) in folders),
            tuple((actor.name, actor.step, actor.done, actor.killed, actor.slot,
                   tuple(sorted(path for path, _ in actor.locks.values()))) for actor in self.actors),
        )

    def broken_now(self) -> str | None:
        if self.errors:
            return f"everyActorFinishes ({self.errors[0]})"
        for actor in self.actors:
            if actor.slot and not {"content", actor.name} <= Folder.disk.get(actor.slot, [0, set()])[1]:
                return "aWorkspaceInUseStays"
        return None

    def broken_at_the_end(self) -> str | None:
        if any(not actor.done for actor in self.actors):
            return "everyActorFinishes (they wait for each other)"
        if self.kills:
            self.start("the schedule", lambda actor: self.worker.clean())
            while self.ready():
                self.move(("step", self.ready()[0].name))
            if self.errors:
                return f"everyActorFinishes ({self.errors[0]})"
        if (ROOT / "retired").iterdir():
            return "aRetiredWorkspaceGoes"
        slots = (ROOT / "workspaces").iterdir()
        repositories = [slot.name[:-9] for slot in slots]
        if len(set(repositories)) < len(repositories):
            return "onlyWarmWorkspacesStay"
        if slots and self.used() > self.worker.BUDGET:
            return "theRootStaysWithinItsBudget"
        if slots and self.free_space() < self.worker.TRIM_BELOW:
            return "theDiskKeepsItsFreeSpace"
        return None

    def close(self) -> None:
        for actor in self.actors:
            if not actor.done:
                actor.kill()
            actor.thread.join()


def explore(model, source: str) -> tuple[int, str | None]:
    """Every state the model reaches, and the first rule that fails, if any.

    A thread cannot be copied, so each branch starts again and repeats the moves that lead to it.
    """
    # What the worker checked before it moves a folder may no longer hold when it does.
    assert source.count("folder.rename(") == 1
    worker = load(source.replace("folder.rename(", "move(folder, "))
    seen: set[tuple] = set()
    todo: list[list[tuple[str, str]]] = [[]]
    while todo:
        path = todo.pop()
        run = Run(model, worker)
        try:
            for move in path:
                run.move(move)
            while True:
                broken, state, following = run.broken_now(), run.state(), run.moves()
                if not broken and state in seen:
                    break
                seen.add(state)
                if not broken and not any(kind == "step" for kind, _ in following):
                    broken, following = run.broken_at_the_end(), []
                if broken:
                    return len(seen), f"{broken} after {', '.join(f'{kind} {name}' for kind, name in path)}"
                if not following:
                    break
                todo.extend([*path, other] for other in following[1:])
                path = [*path, following[0]]
                run.move(following[0])
        finally:
            run.close()
    return len(seen), None


class TwoJobs:
    """Two jobs of one repository reuse the two workspaces that a burst left, while the schedule cleans up."""

    warm, retired = ("a-warm0000", "a-warm0001"), ()
    jobs, cleaners = {"job1": "a", "job2": "a"}, ("schedule",)
    disk, may_refuse, kills = 99, False, 0
    limits = {"BUDGET": 99, "MIN_FREE": 0, "TRIM_BELOW": 0}


class KilledActor:
    """A job ends and two clean-ups overlap. Any of them may be killed at any step."""

    warm, retired = ("a-warm0000", "a-warm0001", "b-warm0000"), ("b-left0000.1",)
    jobs, cleaners = {"job1": "a"}, ("schedule",)
    disk, may_refuse, kills = 99, False, 1
    limits = {"BUDGET": 1, "MIN_FREE": 0, "TRIM_BELOW": 0}


class FullDisk:
    """Two jobs need room that only a clean-up can make. Each must start with it or be refused."""

    warm, retired = ("b-warm0000", "c-warm0000"), ()
    jobs, cleaners = {"job1": "a", "job2": "d"}, ()
    disk, may_refuse, kills = 3, True, 0
    limits = {"BUDGET": 99, "MIN_FREE": 2, "TRIM_BELOW": 2}


MODELS = {"twoJobs": TwoJobs(), "killedActor": KilledActor(), "fullDisk": FullDisk()}

FAULTS = [
    ("twoJobs", "a clean-up ignores the lease of a running job",
     "        if busy(folder):\n            return False\n", "", "aWorkspaceInUseStays"),
    ("twoJobs", "a clean-up moves folders without the lock that guards new leases",
     '            with lock(ROOT / "workspace.lock"):\n                if not any(',
     "            with contextlib.nullcontext():\n                if not any(", "aWorkspaceInUseStays"),
    ("twoJobs", "a clean-up gives up while another one runs",
     '    with lock(ROOT / "cleanup.lock"):\n',
     '    cleaner = lock(ROOT / "cleanup.lock", wait=False)\n    if not cleaner:\n        return 0\n    with cleaner:\n',
     "onlyWarmWorkspacesStay"),
    ("killedActor", "a clean-up deletes nothing that an earlier one left",
     '            for folder in (ROOT / "retired").iterdir():\n                delete(folder)\n',
     '            for folder in (ROOT / "retired").iterdir() if "sizes" in locals() else ():\n                delete(folder)\n',
     "aRetiredWorkspaceGoes"),
    ("killedActor", "a clean-up ignores the budget",
     "    if used > BUDGET or free_space() < TRIM_BELOW:\n", "    if free_space() < TRIM_BELOW:\n",
     "theRootStaysWithinItsBudget"),
    ("fullDisk", "a clean-up ignores the free space",
     "    if used > BUDGET or free_space() < TRIM_BELOW:\n", "    if used > BUDGET:\n", "theDiskKeepsItsFreeSpace"),
]


def main() -> int:
    source = WORKER.read_text()
    failed = False
    for name in sys.argv[1:] or MODELS:
        model = MODELS[name]
        states, violation = explore(model, source)
        problems = [f"the model itself fails: {violation}"] if violation else []
        if states <= 20:
            problems.append(f"explores only {states} states, so its actors never met")
        faults = [fault for fault in FAULTS if fault[0] == name]
        caught = 0
        for _, title, find, replace, breaks in faults:
            if source.count(find) != 1:
                problems.append(f'fault "{title}": `find` occurs {source.count(find)} times in fleet-worker.py, not exactly once')
                continue
            _, found = explore(model, source.replace(find, replace))
            if found and found.split(" ")[0] == breaks:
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
