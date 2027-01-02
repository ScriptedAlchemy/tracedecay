#!/usr/bin/env python3
"""Bounded models of how fleet jobs and clean-ups share one machine, run on fleet-worker.py itself.

Each actor is a thread that runs the worker's own workspace(), shared(), share_packs() or clean(), and through
them retire() and delete(), on real folders in a temporary folder. An actor stops before each step that others can
observe, and the model chooses who goes next, so it reaches every order of those steps. It may also kill one actor at any
step, as SIGKILL would, or let one step of a clean-up fail. What a killed actor held is free again, and none of its
code runs any more.

The model replaces lock(), processes(), folder_size(), free_space(), whole() and clean_in_background(). It therefore says
nothing about which processes the worker finds or what it counts. The tests in test-fleet.py cover those.

These rules hold in every state:

- aFolderWithoutItsMarkerIsNeverUsed: a job builds only on a ready folder, and a ready folder has all its files.
- aFolderInUseIsNeverDeleted.
- aCleanUpErrorNeverFailsAJob.

And at the end, after one more clean-up if an actor was killed or a step failed:

- aFolderWithoutItsMarkerGoes, onlyWarmWorkspacesStay, theFleetStaysWithinItsBudget and theDiskKeepsItsFreeSpace.

Each fault changes the text of fleet-worker.py in memory, never on disk, and names the rule that
must then fail. A rule that survives its fault proves nothing. Run
`python3 .github/tools/xyops/fleet-models.py`, or add the name of one model.
"""

from __future__ import annotations

import concurrent.futures
import contextlib
import os
import shutil
import sys
import tempfile
import threading
import types
from pathlib import Path

WORKER = Path(__file__).with_name("fleet-worker.py")
FILES = {"pack-1", "pack-2"}  # What a complete workspace, store or cache of the model holds.
PACKS = Path("src/.git/objects/pack")


class Killed(BaseException):
    """Unwinds the thread of an actor that no longer exists."""


def load(source: str) -> types.ModuleType:
    module = types.ModuleType("fleet_worker")
    module.__file__ = str(WORKER)
    exec(compile(source, str(WORKER), "exec"), module.__dict__)
    return module


class Folder(type(Path())):
    """A path whose folder was last used when the model says. Real times are too coarse to repeat an order of steps."""

    times: dict = {}

    def stat(self, **options):
        found = super().stat(**options)
        return types.SimpleNamespace(st_mode=found.st_mode, st_uid=found.st_uid, st_dev=1, st_ino=1, st_mtime_ns=0, st_size=found.st_size,
                                     st_mtime=self.times.get(str(self), 0))


class Actor:
    def __init__(self, run: "Run", name: str, work):
        self.run, self.name, self.work = run, name, work
        self.turn, self.paused = threading.Lock(), threading.Lock()
        self.step, self.waits_for, self.locks, self.opened = "start", None, {}, {}
        self.lost: set = set()
        self.uses: dict = {}  # Each folder that it works with, and the files that must stay there.
        self.saw: list = []
        self.is_new = self.passed = self.done = self.killed = self.fails = False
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
                rule = "aCleanUpErrorNeverFailsAJob" if self.passed else "everyActorFinishes"
                self.run.errors.append(f"{rule} ({self.name}: {error!r})")
        self.uses, self.done = {}, True
        self.paused.release()

    def pause(self, step: str, waits_for=None):
        """Stop before a step that other actors can observe, until the model lets this actor go on."""
        if self.killed:
            raise Killed
        self.step, self.waits_for = step, waits_for
        self.paused.release()
        self.turn.acquire()
        if self.killed:
            raise Killed
        if self.fails:
            self.fails = False
            raise OSError("the model lets this step fail")

    def advance(self):
        self.turn.release()
        self.paused.acquire()

    def kill(self):
        self.locks.clear()
        for file in self.opened:  # Its locks on these go too.
            os.close(file)
        self.lost, self.opened = set(self.opened), {}
        self.killed, self.uses = True, {}
        self.advance()


class Lease:
    """A lock file that an actor holds until it closes it or is killed."""

    def __init__(self, actor: Actor, path: Path):
        self.actor = actor
        actor.locks[self] = path

    def close(self):
        if self.actor.locks.get(self, Path()).name == "cleanup.lock":
            self.actor.pause("unlock cleanup.lock")  # It has made its last check, and others still wait.
        path = self.actor.locks.pop(self, None)
        if path:
            self.actor.uses.pop(path.parent, None)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


class System:
    """The `os` of the worker. It stops an actor before it changes what others can see."""

    def __init__(self, run: "Run"):
        self.run = run

    def __getattr__(self, name):
        return getattr(os, name)

    def open(self, path, flags, *mode, **options):
        file = os.open(path, flags, *mode, **options)
        if isinstance(path, Path) and path.is_dir() and not flags & os.O_DIRECTORY:  # hold() does this for its job.
            self.run.by_thread.actor.opened[file] = path
        return file

    def close(self, file):
        actor = self.run.by_thread.actor
        if file not in actor.lost:
            actor.opened.pop(file, None)
            os.close(file)

    def link(self, source, target):
        self.run.by_thread.actor.pause("link a pack")
        os.link(source, target)

    def unlink(self, name, **options):
        if name in (self.run.worker.READY, self.run.worker.OWNER, "pack-2"):  # Half the files are gone then.
            self.run.by_thread.actor.pause(f"unlink {name}")
        os.unlink(name, **options)

    @contextlib.contextmanager
    def scandir(self, place):
        with os.scandir(place) as entries:  # No order is promised. So let the marker come last.
            yield sorted(entries, key=lambda entry: (entry.name == self.run.worker.READY, entry.name))

    def rmdir(self, name, **options):
        if "-" in name:
            self.run.by_thread.actor.pause("remove the folder")
        os.rmdir(name, **options)

    def utime(self, folder):
        if self.run.model.failures:
            self.run.by_thread.actor.pause("touch a folder")
        self.run.touch(folder)


class Run:
    """One order of steps on one machine."""

    def __init__(self, model, worker: types.ModuleType):
        self.model, self.worker, self.kills, self.failures, self.clock = model, worker, 0, 0, 10
        self.errors: list[str] = []
        self.actors: list[Actor] = []
        self.by_thread = threading.local()
        Folder.times = {}
        home = self.home = Folder(tempfile.mkdtemp()).resolve()  # In the TMPDIR of the job, and never beside those of others.
        root = home / "fleet"
        vars(worker).update(
            HOME=home, ROOT=root, WORKSPACES=root / "checkouts", SHARED=root / "shared", TEMPORARY=(home / "tmp",), Path=Folder,
            lock=self.lock, processes=self.processes, free_space=self.free_space, clean_in_background=self.clean_in_background,
            folder_size=lambda folder: (self.size(folder), [], []), read_json=lambda _: {}, write_json=lambda *_: None,
            whole=lambda _listed, src, _env: FILES <= set(os.listdir(src / PACKS.relative_to("src"))),
            shortage=str, say=lambda _: None, print=lambda *_, **__: None, os=System(self),
            subprocess=types.SimpleNamespace(run=lambda *_, **__: None, TimeoutExpired=TimeoutError),
            tempfile=types.SimpleNamespace(mkdtemp=self.mkdtemp), time=types.SimpleNamespace(time=lambda: 2**50, sleep=lambda _: None),
            WARM_WORKSPACES=1, GIB=1, MAX_AGE=float("inf"), SMALL=True, CACHE_CAP=0, **model.limits)
        for place in (worker.WORKSPACES, worker.SHARED, home / "tmp", home / "jobs", home / "cache" / "repo"):
            place.mkdir(parents=True)
        for at, (place, name, ready) in enumerate(model.folders):
            self.complete(home / place / name, ready)
            Folder.times[str(home / place / name)] = at
        for name, work in model.actors.items():
            self.start(name, lambda actor, work=work: work(self, actor))
        for name in model.begun:
            self.move(("step", name))

    def start(self, name: str, work) -> None:
        def begin(actor):
            self.by_thread.actor = actor
            work(actor)

        self.actors.append(Actor(self, name, begin))

    def complete(self, folder: Path, ready: bool = True) -> None:
        """Make what the worker and its jobs leave in a folder."""
        (folder / PACKS).mkdir(parents=True)
        for name in (*(PACKS / name for name in FILES), "lock", "snapshots"):
            (folder / name).touch()
        self.worker.mark(folder)
        if ready:
            (folder / self.worker.READY).touch()

    # What the worker calls.

    def lock(self, path: Path, wait: bool = True, create: bool = True):
        actor = self.by_thread.actor
        if wait and path.parent == self.worker.ROOT:
            actor.pause(f"lock {path.name}", path)
        if any(path in each.locks.values() for each in self.actors):
            if wait:
                raise AssertionError(f"{actor.name} went on without {path}")
            return None
        if not create and not path.is_file():
            raise FileNotFoundError(path)
        path.touch()
        if path.name == "lock":  # A job takes a workspace.
            self.use(actor, path.parent, create)
        return Lease(actor, path)

    def processes(self):
        actor = self.by_thread.actor
        actor.saw = [folder.name for folder in self.all()]  # It goes on with what it saw, so that is part of the state.
        actor.pause("look at all processes")
        use = self.worker.Use()
        use.paths = {str(path) for actor in self.actors for path in (*actor.locks.values(), *actor.opened.values())}
        actor.saw.append(sorted(use.paths))
        actor.pause("have looked at all processes")
        return use

    def mkdtemp(self, prefix: str, dir: Path) -> str:
        folder = dir / f"{prefix}{self.by_thread.actor.name:_<8}"
        folder.mkdir()
        self.touch(folder)
        return str(folder)

    def touch(self, folder: Path) -> None:
        self.clock += 1
        Folder.times[str(folder)] = self.clock

    def clean_in_background(self) -> None:
        self.start(f"clean after {self.by_thread.actor.name}", lambda _: self.worker.clean())

    def size(self, folder: Path) -> int:
        return int(any((folder / PACKS / name).exists() for name in FILES))

    def used(self) -> int:
        return sum(self.size(folder) for folder in self.all())

    def free_space(self) -> int:
        return self.model.disk - self.used()

    def all(self) -> list[Path]:
        places = (self.worker.WORKSPACES, self.worker.SHARED, self.home / "tmp", self.home / "cache" / "repo")
        return [folder for place in places for folder in sorted(place.iterdir())]

    # What the actors do.

    def use(self, actor: Actor, folder: Path, mine: bool) -> None:
        """An actor begins to work with a folder, which must stay as it is from now on."""
        if not mine and not (self.worker.is_ready(folder) and self.size(folder)):
            self.errors.append(f"aFolderWithoutItsMarkerIsNeverUsed ({actor.name} uses {folder.name})")
        (folder / actor.name).touch()
        actor.is_new = mine
        actor.uses[folder] = set(self.files(folder))

    def files(self, folder: Path) -> list[str]:
        return sorted(str(path.relative_to(folder)) for path in folder.rglob("*") if not path.is_dir()) if folder.exists() else []

    def job(self, actor: Actor, repo: str = "a", clean_first: bool = False, store: bool = False) -> None:
        """What execute() does."""
        worker = self.worker
        try:
            with worker.workspace(repo, clean_first, lambda _: [worker.shared("store")] if store else []) as held:
                slot, shared = held if store else (held, None)
                is_new = actor.is_new
                if shared:
                    self.use(actor, shared, shared.name.endswith(f"{actor.name:_<8}"))
                if is_new:
                    (slot / PACKS).mkdir(parents=True)
                    worker.share_packs(repo, slot / "snapshots", slot / "src", {})
                    for name in (*(PACKS / name for name in FILES), "snapshots"):
                        (slot / name).touch()
                    (slot / worker.READY).touch()
                actor.pause("run the command")
                actor.uses, actor.passed = {}, True
        except worker.WorkerError:
            if not self.model.may_refuse:
                raise

    def job_script(self, actor: Actor) -> None:
        """What t3-linux.sh does: it opens its new folder and then marks it."""
        folder = self.home / "tmp" / "script-1"
        folder.mkdir()
        file = self.worker.os.open(folder, os.O_RDONLY)
        actor.pause("mark the folder")
        self.worker.mark(folder)
        self.use(actor, folder, True)
        actor.pause("run the command")
        actor.uses = {}
        self.worker.os.close(file)

    def mac_job(self, actor: Actor, began: bool = False) -> None:
        """What mac-job.sh does: it opens its folder in `jobs` and then looks whether the cache is ready."""
        work, cache = self.home / "jobs" / "j1", self.home / "cache" / "repo" / "npm"
        work.mkdir()
        file = self.worker.os.open(work, os.O_RDONLY)
        if began or actor.pause("look at the cache") or self.worker.is_ready(cache):
            self.use(actor, cache, began)
        actor.pause("run the command")
        actor.uses = {}
        self.worker.os.close(file)
        work.rmdir()

    # What the model does.

    def ready(self) -> list[Actor]:
        held = {path for actor in self.actors for path in actor.locks.values()}
        return [actor for actor in self.actors if not actor.done and actor.waits_for not in held]

    def moves(self) -> list[tuple[str, str]]:
        ready = self.ready()
        steps = [("step", actor.name) for actor in ready]
        if self.model.kills > self.kills:
            steps += [("kill", actor.name) for actor in self.actors if not actor.done and actor.step != "start"]
        if self.model.failures > self.failures:  # A clean-up, or what a job does after its command.
            steps += [("fail", actor.name) for actor in ready if (actor.passed or "job" not in actor.name.split()[0])
                      and actor.step.startswith(("unlink", "remove", "touch"))]
        return steps

    def move(self, move: tuple[str, str]) -> None:
        kind, name = move
        actor = next(actor for actor in self.actors if actor.name == name)
        if kind == "kill":
            self.kills += 1
            return actor.kill()
        if kind == "fail":
            self.failures += 1
            actor.fails = True
        actor.waits_for = None
        actor.advance()

    def state(self) -> tuple:
        folders = sorted(self.all(), key=lambda folder: (Folder.times.get(str(folder), 0), folder))  # Only the order of times counts.
        return (
            tuple((folder.name, tuple(self.files(folder))) for folder in folders), self.kills, self.failures,
            tuple((actor.name, actor.step, actor.done, actor.killed, actor.passed, tuple(sorted(actor.uses)), str(actor.saw),
                   tuple(sorted(actor.locks.values())), tuple(sorted(actor.opened.values()))) for actor in self.actors),
        )

    def broken_now(self) -> str | None:
        if self.errors:
            return self.errors[0]
        for folder in self.all():
            if self.worker.marked(folder) and self.worker.is_ready(folder) and self.size(folder) \
                    and not {str(PACKS / name) for name in FILES} <= set(self.files(folder)):
                return "aFolderWithoutItsMarkerIsNeverUsed (a ready folder is not whole)"
        for actor in self.actors:
            for folder, files in actor.uses.items():
                if not files <= set(self.files(folder)) | {self.worker.READY}:
                    return "aFolderInUseIsNeverDeleted"
        return None

    def broken_at_the_end(self) -> str | None:
        if any(not actor.done for actor in self.actors):
            return "everyActorFinishes (they wait for each other)"
        if self.kills or self.failures or self.model.leaves:
            self.start("the schedule", lambda _: self.worker.clean())
            while self.ready():
                self.move(("step", self.ready()[0].name))
            if self.errors:
                return self.errors[0]
        # A kill right after the mark has gone leaves an empty folder, which is nobody's.
        if any(self.files(folder) and not self.worker.is_ready(folder) for folder in self.all()):
            return "aFolderWithoutItsMarkerGoes"
        slots = [slot for slot in self.worker.WORKSPACES.iterdir() if self.files(slot)]
        repositories = [slot.name[:-9] for slot in slots]
        if len(set(repositories)) < len(repositories):
            return "onlyWarmWorkspacesStay"
        if slots and self.used() > self.worker.BUDGET:
            return "theFleetStaysWithinItsBudget"
        if slots and self.free_space() < self.worker.TRIM_BELOW:
            return "theDiskKeepsItsFreeSpace"
        return None

    def close(self) -> None:
        for actor in self.actors:
            if not actor.done:
                actor.kill()
            actor.thread.join()
        shutil.rmtree(self.home)


def explore(model, source: str) -> tuple[int, str | None]:
    """Every state the model reaches, and the first rule that fails, if any.

    A thread cannot be copied, so each branch starts again and repeats the moves that lead to it.
    """
    worker = load(source)
    seen: set[int] = set()
    todo: list[list[tuple[str, str]]] = [[]]
    while todo:
        path = todo.pop()
        run = Run(model, worker)
        try:
            for move in path:
                run.move(move)
            while True:
                broken, state, following = run.broken_now(), hash(repr(run.state()).replace(str(run.home), "")), run.moves()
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


SLOTS, STORES, CACHE = "fleet/checkouts", "fleet/shared", "cache/repo"
ROOMY = {"BUDGET": 99, "MIN_FREE": 0, "TRIM_BELOW": 0}


def schedule(run: Run, _actor: Actor) -> None:
    run.worker.clean()


class Model:
    folders, actors, limits = (), {}, ROOMY
    disk, may_refuse, kills, failures = 99, False, 0, 0
    begun = ()  # Actors that run before the others begin.
    leaves = False  # Whether an actor ends without a clean-up of its own.


class TwoJobs(Model):
    """Two jobs of one repository reuse the two workspaces that a burst left, while the schedule cleans up."""

    folders = ((SLOTS, "a-warm0000", True), (SLOTS, "a-warm0001", True))
    actors = {"job1": Run.job, "job2": Run.job}


class KilledActor(Model):
    """A job starts beside a clean-up that gives up one of two workspaces. Any actor may be killed at any step."""

    folders = ((SLOTS, "a-warm0000", True), (SLOTS, "a-warm0001", True))
    actors, kills = {"job1": Run.job, "schedule": schedule}, 1


class UnfinishedDeletions(Model):
    """A job starts beside a workspace and a store that a killed clean-up left half deleted, and may be killed too."""

    folders = ((SLOTS, "a-left0000", False), (STORES, "store-left0000", False))
    actors, kills = {"job1": lambda run, actor: run.job(actor, store=True)}, 1


class FullDisk(Model):
    """A job needs room that only a clean-up can make, and the schedule cleans up too. It must start with room or be refused."""

    folders = ((SLOTS, "b-warm0000", True), (SLOTS, "c-warm0000", True))
    actors = {"job1": Run.job, "schedule": schedule}
    disk, may_refuse, limits = 3, True, {"BUDGET": 99, "MIN_FREE": 2, "TRIM_BELOW": 2}


class SharedPacks(Model):
    """A second job links the packs of the only warm workspace, whose job ends. Then a clean-up wants that workspace."""

    folders, limits = ((SLOTS, "a-warm0000", True),), {**ROOMY, "BUDGET": 0}
    actors = {"job1": Run.job, "job2": Run.job}


class JobScript(Model):
    """A job script makes and marks its folder while a clean-up looks for folders that nobody uses."""

    actors, leaves = {"script": Run.job_script, "schedule": schedule}, True


class PullRequestJob(Model):
    """A pull request job of the MacBook starts while a clean-up gives up a cache over its limit. Either may be killed."""

    folders = ((CACHE, "npm", True),)
    actors, kills = {"script": Run.mac_job, "schedule": schedule}, 1


class StoppedCacheCleanUp(Model):
    """A clean-up was killed between taking the marker of a cache and seeing that a job had just begun to use it."""

    folders, leaves, begun = ((CACHE, "npm", False),), True, ("script",)
    actors = {"script": lambda run, actor: run.mac_job(actor, began=True), "schedule": schedule}


class BrokenCleanUp(Model):
    """One step after a job's command, or one step of a clean-up, fails."""

    folders = ((SLOTS, "b-left0000", False), (SLOTS, "a-warm0000", True))
    actors, failures, limits = {"job1": Run.job}, 1, {**ROOMY, "BUDGET": 0}


MODELS = {"twoJobs": TwoJobs(), "killedActor": KilledActor(), "unfinishedDeletions": UnfinishedDeletions(), "fullDisk": FullDisk(), "sharedPacks": SharedPacks(),
          "jobScript": JobScript(), "pullRequestJob": PullRequestJob(), "stoppedCacheCleanUp": StoppedCacheCleanUp(),
          "brokenCleanUp": BrokenCleanUp()}

FAULTS = [
    ("sharedPacks", "a clean-up chooses without the lock under which jobs choose",
     '    with lock(ROOT / "workspace.lock"):\n        garbage', "    with contextlib.nullcontext():\n        garbage", "aFolderInUseIsNeverDeleted"),
    ("jobScript", "a clean-up takes folders that a process uses",
     "    idle = [folder for folder in folders if not in_use(folder, use)]\n", "    idle = folders\n", "aFolderInUseIsNeverDeleted"),
    ("twoJobs", "a clean-up gives up while another one runs",
     '    with lock(ROOT / "cleanup.lock"):\n',
     '    cleaner = lock(ROOT / "cleanup.lock", wait=False)\n    if not cleaner:\n        return 0\n    with cleaner:\n',
     "onlyWarmWorkspacesStay"),
    ("unfinishedDeletions", "a job takes a workspace without its marker",
     'slot.name.startswith(repo + "-") and is_ready(slot) and not (use', 'slot.name.startswith(repo + "-") and not (use',
     "aFolderWithoutItsMarkerIsNeverUsed"),
    ("unfinishedDeletions", "a job takes a store without its marker",
     " if folder.name[:-9] == name and is_ready(folder)]", " if folder.name[:-9] == name]", "aFolderWithoutItsMarkerIsNeverUsed"),
    ("killedActor", "a deletion leaves the marker for the end",
     "        os.unlink(READY, dir_fd=inside)\n", "        pass\n", "aFolderWithoutItsMarkerIsNeverUsed"),
    ("unfinishedDeletions", "a clean-up leaves what an earlier one did not finish",
     "garbage = [folder for folder in idle if not is_ready(folder) and (folder in others or not taken(folder, since))]", "garbage = []", "aFolderWithoutItsMarkerGoes"),
    ("killedActor", "a deletion removes the fleet's mark first",
     "elif folder != top or entry.name != OWNER:", "else:", "aFolderWithoutItsMarkerGoes"),
    ("brokenCleanUp", "a clean-up ignores the budget",
     "    if used > BUDGET or free_space() < TRIM_BELOW:\n", "    if free_space() < TRIM_BELOW:\n", "theFleetStaysWithinItsBudget"),
    ("fullDisk", "a clean-up ignores the free space",
     "    if used > BUDGET or free_space() < TRIM_BELOW:\n", "    if used > BUDGET:\n", "theDiskKeepsItsFreeSpace"),
    ("sharedPacks", "a job links packs without the lock under which a clean-up chooses",
     '    with lock(ROOT / "workspace.lock"):  # No clean-up chooses', "    with contextlib.nullcontext():  # No clean-up chooses",
     "everyActorFinishes"),
    ("jobScript", "a clean-up looks at the processes before it lists the folders",
     "    folders, others = [folder for folder in fleet_folders() if folder not in problems], old_t3_code_jobs()\n    use = processes()\n",
     "    use = processes()\n    folders, others = [folder for folder in fleet_folders() if folder not in problems], old_t3_code_jobs()\n", "aFolderInUseIsNeverDeleted"),
    ("pullRequestJob", "a clean-up does not look for a job again after it has taken the marker",
     "        if folder.parent in pull_request_caches() and not pull_requests_idle(processes()):\n", "        if False:\n", "aFolderInUseIsNeverDeleted"),
    ("stoppedCacheCleanUp", "a clean-up finishes a cache whose job began before its marker went",
     "    if SMALL and not pull_requests_idle(use):", "    if False:", "aFolderInUseIsNeverDeleted"),
    ("twoJobs", "a clean-up gives up a workspace that a job took after the look at all processes",
     "if not taken(folder, since) and retire(folder):", "if retire(folder):", "aFolderInUseIsNeverDeleted"),
    ("brokenCleanUp", "an error after the command of a job reaches its result",
     '        say(f"fleet worker: {step} failed: {error!r}")\n', "        raise\n", "aCleanUpErrorNeverFailsAJob"),
    ("brokenCleanUp", "a folder that cannot go stops the clean-up",
     "                    if marked(folder):  #", "                    raise\n                    if marked(folder):  #", "everyActorFinishes"),
]


def check(name: str) -> tuple[bool, str]:
    source, model = WORKER.read_text(), MODELS[name]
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
    return not problems, "\n".join([f"{'FAIL' if problems else 'ok  '} {name}: {states} states, {caught}/{len(faults)} faults caught",
                                    *(f"       {problem}" for problem in problems)])


def main() -> int:
    names, passed = sys.argv[1:] or list(MODELS), True
    with concurrent.futures.ProcessPoolExecutor(min(8, len(names))) as pool:
        for good, text in pool.map(check, names):
            print(text, flush=True)
            passed &= good
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
