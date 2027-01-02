#!/usr/bin/env python3
"""Fleet tests: the real client and worker code, local Git repositories and a fake xyOps conductor."""

from argparse import Namespace
from contextlib import contextmanager, redirect_stderr, redirect_stdout, suppress
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory, mkdtemp
from threading import Thread
from unittest import TestCase, main, skipUnless
from unittest.mock import Mock, patch
import base64
import getpass
import importlib.machinery
import importlib.util
import json
import os
import re
import resource
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import traceback


def load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, str(Path(__file__).with_name(file)))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


sys.dont_write_bytecode = True
fleet = load("fleet", "fleet")
worker = load("fleet_worker", "fleet-worker.py")
OPTIONS = Namespace(timeout=60, setup="auto", clean=False)
# Each test sets its own folders. A thread that outlives its test must not find the real ones of this account.
NOWHERE = Path("/nonexistent")
PLACES = {"HOME": Path(), "ROOT": Path(".cache/fleet"), "WORKSPACES": Path(".cache/fleet/checkouts"), "SHARED": Path(".cache/fleet/shared")}
vars(worker).update({name: NOWHERE / path for name, path in PLACES.items()}, TEMPORARY=(NOWHERE,))
# main() puts this folder into the environment. So every process of this run can be told from the others on a busy machine.
RUN = os.environ.get("FLEET_TEST_RUN", "")


def processes_of_this_run():
    """Return the command of each process that has this run's folder in its command or its environment, by its ID."""
    if sys.platform == "darwin":
        with subprocess.Popen(["ps", "-xEww", "-o", "pid=,command="], stdout=subprocess.PIPE) as ps:
            lines = [line.split(None, 1) for line in ps.communicate()[0].decode(errors="replace").splitlines() if RUN in line]
        found = {int(pid): command for pid, command in lines if int(pid) != ps.pid}
    else:
        found = {}
        for process in Path("/proc").glob("[0-9]*"):
            with suppress(OSError):
                text = (process / "cmdline").read_bytes() + (process / "environ").read_bytes()
                if RUN.encode() in text:
                    found[int(process.name)] = text.replace(b"\0", b" ").decode(errors="replace")
    return {pid: command[:150] for pid, command in found.items() if pid != os.getpid()}


class Processes:
    """`/proc` with the processes of this run alone. Another job on this machine can have one that hides what it uses."""

    hidden = ()

    def glob(self, _pattern):
        return [Path("/proc", str(pid)) for pid in (os.getpid(), *processes_of_this_run(), *self.hidden)]


@contextmanager
def chdir(path):
    # The macOS workers ship Python 3.9, before contextlib.chdir.
    previous = Path.cwd()
    try:
        os.chdir(path)
        yield
    finally:
        os.chdir(previous)


def git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, stdout=subprocess.PIPE).stdout


class FleetTests(TestCase):
    def setUp(self):
        self.root = Path(mkdtemp()).resolve()
        self.addCleanup(self.remove)
        self.src = self.root / "checkout"
        self.src.mkdir()
        git(self.src, "init", "-q")
        git(self.src, "config", "user.name", "Fleet Fixture")
        git(self.src, "config", "user.email", "fleet@example.invalid")
        git(self.src, "config", "commit.gpgsign", "false")
        (self.src / ".gitignore").write_text(".env\nnode_modules/\n")
        (self.src / "tracked").write_text("committed\n")
        (self.src / "deleted").write_text("remove me\n")
        git(self.src, "add", ".")
        git(self.src, "commit", "-qm", "unpublished fixture")

        # Fixture jobs must never queue behind real CI jobs on the test machine.
        self.admit = self.root / "ci-admit"
        self.installs = self.root / "installs"
        self.installs.touch()
        temporary = (self.root / "tmp", self.root / "shm")
        for folder in temporary:
            folder.mkdir()
        # A clean-up in the background must not outlive a run that is killed. Only it calls this.
        self.enterContext_(patch.object(os, "nice", lambda _: signal.alarm(60)))
        fork, self.forked = os.fork, []
        self.enterContext_(patch.object(os, "fork", lambda: self.forked.append(fork()) or self.forked[-1]))
        for name, value in {
            **{name: self.root / path for name, path in PLACES.items()}, "TEMPORARY": temporary, "PROC": Processes(),
            "WARM_WORKSPACES": 1, "BUDGET": float("inf"), "MIN_FREE": 0, "TRIM_BELOW": 0, "ADMIT": str(self.admit),
            "toolchain": lambda *_: None,
            "JS_SETUPS": {"pnpm-lock.yaml": f"echo run >> {self.installs}; test ! -e fail && "
                                            "mkdir -p node_modules && cp pnpm-lock.yaml node_modules/lock"},
        }.items():
            self.enterContext_(patch.object(worker, name, value))
        self.addCleanup(self.wait_for_cleanups)
        self.sent = []

    def remove(self):
        subprocess.run(["find", self.root, "-type", "d", "!", "-perm", "-u+rwx", "-exec", "chmod", "u+rwx", "{}", ";"], check=True)
        subprocess.run(["rm", "-rf", self.root], check=True)

    def enterContext_(self, context):  # Python 3.9 has no enterContext.
        value = context.__enter__()
        self.addCleanup(context.__exit__, None, None, None)
        return value

    def wait_for_cleanups(self):
        """Wait for the clean-ups that finished jobs left running in the background."""
        while self.forked:
            with suppress(ChildProcessError):
                os.waitpid(self.forked.pop(), 0)

    def snapshot(self, allow_secrets=False):
        scratch = TemporaryDirectory(dir=self.root)
        self.addCleanup(scratch.cleanup)
        with chdir(self.src):
            return fleet.Snapshot(scratch.name, allow_secrets)

    def run_fleet(self, script="true", *, argv=None, setup="auto", clean=False):
        """Run one job as the worker does, with the pack handed over directly. Return its exit code and the log as the client shows it."""
        snapshot = self.snapshot()
        manifest = {key: getattr(snapshot, key) for key in fleet.SNAPSHOT_FIELDS}
        manifest.update(argv=argv or ["sh", "-c", script], nonce="0" * 32, setup=setup, clean=clean)

        def receive(_manifest, snapshots, src, env, job_dir):
            pack = Path(job_dir) / "pack"
            pack.write_bytes(snapshot.pack(*worker.known_objects(snapshots, src, env)))
            self.sent.append(pack.stat().st_size)
            with pack.open("rb") as data:
                worker.git(src, env, "index-pack", "--stdin", stdin=data, capture=True)
            pack.unlink()

        log = self.root / "log"
        job = TemporaryDirectory(dir=self.root)
        self.addCleanup(job.cleanup)
        with log.open("w") as output, chdir(job.name), patch.object(sys, "stdout", output), \
                patch.object(worker, "receive_pack", receive), \
                patch.object(worker, "load_manifest", lambda: (manifest, "linux", "x64", "ubuntu-main")):
            code = worker.execute()
        return code, re.sub(r"fleet-output 0{32} (\S+)\n", lambda line: base64.b64decode(line[1]).decode(errors="replace"), log.read_text())

    def script(self):
        """The source of the worker, for a process of its own that must not find the real /tmp of this account.

        It sees no process but itself. GitHub's machine has one of the same account that hides what it uses, so a clean-up keeps everything.
        """
        source = Path(worker.__file__).read_text()
        processes = self.root / "processes"
        if not processes.exists():
            processes.mkdir()
            (processes / "1").symlink_to("/proc/self")
        self.assertEqual(source.count('PROC = Path("/proc")'), 1)
        source = source.replace('PROC = Path("/proc")', f"PROC = Path({str(processes)!r})")
        for place, folder in (("/tmp", "tmp"), ("/dev/shm", "shm")):
            self.assertEqual(source.count(f'Path("{place}")'), 1)
            source = source.replace(f'Path("{place}")', f"Path({str(self.root / folder)!r})")
        return source

    def workspaces(self):
        self.wait_for_cleanups()
        return [path / "src" for path in sorted(worker.WORKSPACES.iterdir())]

    def test_worker_calls_the_local_admission_hook_once_per_job(self):
        self.admit.write_text('#!/bin/sh\necho admitted >> "$0.log"\n')
        self.admit.chmod(0o755)
        code, log = self.run_fleet()
        self.assertEqual(code, 0, log)
        self.assertEqual((self.root / "ci-admit.log").read_text(), "admitted\n")

    def test_worker_gets_the_exact_checkout(self):
        (self.src / "tracked").write_text("staged\n")
        git(self.src, "add", "tracked")
        (self.src / "tracked").write_text("working\n")
        (self.src / "deleted").rename(self.src / "renamed")
        (self.src / "renamed").chmod(0o755)
        (self.src / "untracked ' file").write_text("untracked\n")
        (self.src / ".env").write_text("ignored\n")
        git(self.src, "add", "-f", ".env")
        (self.src / "node_modules").mkdir()
        (self.src / "node_modules" / "cache").write_text("ignored\n")
        os.symlink("tracked", self.src / "link")
        index = (self.src / ".git" / "index").read_bytes()
        self.assertEqual(self.run_fleet()[0], 0)
        self.assertEqual(index, (self.src / ".git" / "index").read_bytes())
        copy, = self.workspaces()
        self.assertEqual({path.name for path in copy.iterdir()},
                         {".git", ".gitignore", "tracked", "renamed", "untracked ' file", "link"})
        self.assertEqual((copy / "tracked").read_text(), "working\n")
        self.assertTrue(os.access(copy / "renamed", os.X_OK))
        self.assertEqual(os.readlink(copy / "link"), "tracked")
        self.assertEqual(git(copy, "rev-parse", "HEAD"), git(self.src, "rev-parse", "HEAD"))
        self.assertEqual(git(copy, "show", ":tracked"), b"staged\n")
        self.assertNotIn(b".env", git(copy, "status", "--short"))

    def test_reused_workspace_drops_stale_files_and_keeps_ignored_and_unchanged_ones(self):
        self.run_fleet("mkdir node_modules; touch node_modules/warm stale; echo broken > tracked; "
                       "rm deleted; git add -A; git checkout -qb other; touch .git/index.lock")
        copy, = self.workspaces()
        os.utime(copy / ".gitignore", (1, 1))
        self.run_fleet()  # Adopts the changed time.
        before = (copy / ".gitignore").stat().st_mtime_ns
        (self.src / "deleted").unlink()
        (self.src / "new").touch()
        self.assertEqual(self.run_fleet()[0], 0)
        self.assertEqual({path.name for path in copy.iterdir()},
                         {".git", ".gitignore", "tracked", "new", "node_modules"})
        self.assertTrue((copy / "node_modules" / "warm").exists())
        self.assertEqual((copy / "tracked").read_text(), "committed\n")
        self.assertEqual((copy / ".gitignore").stat().st_mtime_ns, before)

    def test_only_missing_objects_travel_and_new_workspaces_share_packs(self):
        (self.src / "large").write_bytes(os.urandom(100_000))
        self.run_fleet()
        self.run_fleet()
        repo = self.snapshot().repo
        with patch.object(worker, "WARM_WORKSPACES", 2), worker.workspace(repo, False):  # Another job holds the first.
            self.run_fleet()
            self.wait_for_cleanups()
        self.assertEqual(len(self.workspaces()), 2)
        self.assertGreater(self.sent[0], 100_000)
        self.assertLess(max(self.sent[1:]), 1000)

    def busy_workspace(self):
        """Return the warm workspace of four jobs, each with its own Git pack, and the lease of a fifth one."""
        for n in range(4):
            (self.src / f"f{n}").write_text(f"{n}\n" * 50)
            git(self.src, "add", ".")
            git(self.src, "commit", "-qm", str(n))
            self.assertEqual(self.run_fleet()[0], 0)
        self.wait_for_cleanups()
        slot = self.workspaces()[0].parent
        lease = worker.lock(slot / "lock")
        self.addCleanup(lease.close)
        return slot, lease

    def run_whole(self):
        """Run a job that fails unless each file of its history is there."""
        code, log = self.run_fleet("git fsck --connectivity-only && cat f0 f3")
        self.assertEqual(code, 0, log)

    @contextmanager
    def after_the_first_link(self, work):
        original, done = os.link, []

        def link(*args, **kwargs):
            original(*args, **kwargs)
            if not done:
                done.append(work())

        with patch.object(os, "link", link):
            yield
        self.assertEqual(len(done), 1)

    def test_a_clean_up_cannot_take_a_workspace_while_its_packs_are_linked(self):
        slot, lease = self.busy_workspace()
        cleaning = Thread(target=worker.clean)

        def end():  # The other job ends, and a clean-up wants its workspace.
            lease.close()
            os.utime(slot, (1, 1))
            cleaning.start()
            time.sleep(0.5)
            self.assertTrue(worker.is_ready(slot))

        with self.after_the_first_link(end):
            self.run_whole()
        cleaning.join()
        self.wait_for_cleanups()
        self.assertFalse(slot.exists())
        self.assertLess(self.sent[-1], 1000)  # All packs came from the other workspace.

    def test_packs_that_are_not_whole_are_not_used(self):
        slot, _ = self.busy_workspace()
        pack = max((slot / "src" / ".git" / "objects" / "pack").glob("*.pack"), key=lambda path: path.stat().st_size)
        for file in pack.parent.glob(pack.stem + ".*"):
            file.unlink()
        damaged = {file.name for file in pack.parent.iterdir()}
        with patch.object(worker, "clean_in_background", lambda: None):
            self.run_whole()
        new, = (path for path in worker.WORKSPACES.iterdir() if path != slot)
        self.assertEqual(damaged & {file.name for file in (new / "src" / ".git" / "objects" / "pack").iterdir()}, set())
        self.assertGreater(self.sent[-1], self.sent[0])  # Every commit was sent, and not only the last one.
        self.run_whole()

    def test_a_commit_that_lacks_a_file_is_not_whole(self):
        old = git(self.src, "rev-parse", "HEAD:tracked").decode().strip()
        (self.src / "tracked").write_text("changed\n")
        git(self.src, "commit", "-qam", "changed")
        self.assertTrue(worker.whole("", self.src, None))
        (self.src / ".git" / "objects" / old[:2] / old[2:]).unlink()
        self.assertFalse(worker.whole("", self.src, None))

    def test_only_a_new_workspace_beside_a_warm_one_waits_for_the_check_of_all_packs(self):
        calls, original = [], worker.whole
        with patch.object(worker, "whole", lambda *args: calls.append(1) or original(*args)):
            slot, lease = self.busy_workspace()
            self.assertEqual(calls, [])
            self.assertEqual(self.run_fleet()[0], 0)
            self.assertEqual(calls, [1])

    def test_no_job_uses_a_workspace_in_which_git_failed(self):
        (self.src / "large").write_bytes(os.urandom(100_000))
        self.assertEqual(self.run_fleet("mkdir node_modules; touch node_modules/warm")[0], 0)
        broken, = self.workspaces()
        for pack in (broken / ".git" / "objects" / "pack").glob("*.pack"):
            pack.chmod(0o600)
            pack.write_bytes(b"")
        (self.src / "tracked").write_text("changed\n")
        with self.assertRaisesRegex(worker.WorkerError, "git failed.*next job does not use"):
            self.run_fleet()
        code, log = self.run_fleet("ls node_modules; git fsck --connectivity-only && wc -c large")
        self.assertEqual(code, 0, log)
        self.assertNotIn("warm", log)
        new, = self.workspaces()
        self.assertNotEqual(new, broken)

    def test_a_workspace_is_ready_only_once_its_checkout_is_complete(self):
        def stopped(*_):
            raise worker.Stopped

        for step in ("receive_pack", "checkout"):
            with patch.object(worker, "clean_in_background", lambda: None):
                with patch.object(worker, "git" if step == "receive_pack" else step, stopped), self.assertRaises(worker.Stopped):
                    self.run_fleet()
                slot, = worker.WORKSPACES.iterdir()
                self.assertFalse(worker.is_ready(slot))
                self.assertEqual(self.run_fleet(f"test ! -e {slot}/used && touch {slot}/used")[0], 0)
            worker.clean()
            self.assertFalse(slot.exists())
            self.assertEqual(len(self.workspaces()), 1)
            worker.delete(self.workspaces()[0].parent)

    def test_clean_gives_up_the_warm_workspace_and_starts_an_empty_one(self):
        self.run_fleet("mkdir node_modules; touch node_modules/warm")
        old, = self.workspaces()
        with patch.object(worker, "WARM_WORKSPACES", 2):
            self.assertEqual(self.run_fleet("test ! -e node_modules", clean=True)[0], 0)
            new, = self.workspaces()
        self.assertNotEqual(new, old)

    def folder(self, place, name, *, ready=True, megabytes=0, used=0):
        """Leave an idle folder of the fleet that a job last used `used` seconds after the others."""
        worker.make_folders()
        place.mkdir(parents=True, exist_ok=True)
        folder = worker.create(place, name)
        (folder / "content").write_bytes(os.urandom(megabytes * 2**20))
        if ready:
            (folder / worker.READY).touch()
        os.utime(folder, (time.time() - 1000 + used,) * 2)
        return folder

    def warm(self, repo, *, branches=None, used=0, **options):
        slot = self.folder(worker.WORKSPACES, repo, **options)
        (slot / "lock").touch()
        at = time.time() - 1000 + used
        if branches:
            (slot / "branches").write_text("".join(f"{name}\n" for name in branches))
            os.utime(slot / "branches", (at, at))
        os.utime(slot, (at, at))
        return slot

    def caches(self, **sizes):
        """Make caches of pull request jobs as mac-job.sh does, each used a second after the one before."""
        made = []
        for at, (name, megabytes) in enumerate(sizes.items()):
            made.append(self.root / "cache" / "repo" / name.replace("_", "-"))
            self.folder(made[-1].parent, "new", megabytes=megabytes).rename(made[-1])
            worker.mark(made[-1])
            os.utime(made[-1], (time.time() - 1000 + at,) * 2)
        return made

    @contextmanager
    def held(self, *folders):
        """Hold folders as a job does."""
        files = [worker.hold(folder) for folder in folders]
        try:
            yield
        finally:
            for file in files:
                os.close(file)

    def every_kind(self, **options):
        """One folder in each place where the fleet makes folders."""
        return [self.warm("repo", **options), *(self.folder(place, name, **options) for place, name in (
            (worker.SHARED, "downloads"), (worker.TEMPORARY[0], "xyops-abcdefgh"), (worker.TEMPORARY[1], "td-package"),
            (self.root / "jobs", "j1"), (self.root / "pr-checks", "j2"), (self.root / "cache" / "repo", "npm")))]

    @contextmanager
    def disk(self, megabytes, **limits):
        """A disk that only the fleet uses, and limits in MiB."""
        def free():
            return megabytes * 2**20 - sum(f.lstat().st_size for f in self.root.rglob("content"))

        with patch.multiple(worker, free_space=free, **{name: size * 2**20 for name, size in limits.items()}):
            yield

    def left(self, *folders):
        return [folder.exists() for folder in folders]

    def clean(self, **limits):
        """Run a clean-up and return what it says."""
        with redirect_stdout(StringIO()) as log, patch.multiple(worker, **limits) if limits else redirect_stderr(StringIO()):
            worker.clean()
        return log.getvalue()

    def assert_goes(self, folder):
        """Wait for a clean-up in the background. If it leaves the folder, say why."""
        end = time.time() + 120
        while folder.exists() and time.time() < end:
            time.sleep(0.05)
        self.assertFalse(folder.exists(), (worker.ROOT / "cleanup.log").exists() and (worker.ROOT / "cleanup.log").read_text())

    def test_a_busy_cache_never_rejects_a_job_and_shrinks_as_jobs_end(self):
        with worker.workspace("repo", False) as first:
            (first / worker.READY).touch()
            with worker.workspace("repo", False) as second:
                self.assertNotEqual(first, second)
                (second / worker.READY).touch()
            self.wait_for_cleanups()
            self.assertEqual(self.left(first, second), [True, True])
        self.wait_for_cleanups()
        self.assertEqual(self.left(first, second), [True, False])  # The first one ended last.
        with worker.workspace("repo", False) as reused:
            self.assertEqual(reused, first)

    def test_a_finished_job_leaves_one_warm_workspace_whether_it_passed_or_failed(self):
        older, other = self.warm(self.snapshot().repo), self.warm("other")
        for code in (3, 0):
            self.assertEqual(self.run_fleet(f"exit {code}", clean=True)[0], code)
            self.assertEqual(len(self.workspaces()), 2)
        self.assertEqual(self.left(older, other), [False, True])

    def test_warm_workspaces_beyond_the_limit_go_oldest_first(self):
        slots = [self.warm("repo", used=n) for n in (2, 1, 3)]
        other = self.warm("other")
        self.clean(WARM_WORKSPACES=2)
        self.assertEqual(self.left(*slots, other), [True, False, True, True])

    def test_what_nobody_used_for_seven_days_goes(self):
        for used, stays in ((-worker.MAX_AGE, False), (2000 - worker.MAX_AGE, True)):
            folders = [self.warm("repo", used=used), self.folder(worker.SHARED, "store-2027-01", used=used)]
            self.clean()
            self.assertEqual(self.left(*folders), [stays] * 2)

    def test_over_budget_the_least_recently_used_goes_first_and_one_in_use_stays(self):
        in_use, old, recent = (self.warm(name, megabytes=2, used=n) for n, name in enumerate("abc"))
        with self.disk(100, BUDGET=5), worker.lock(in_use / "lock"):
            self.assertLess(worker.clean(), 5 * 2**20)
        self.assertEqual(self.left(in_use, old, recent), [True, False, True])
        with self.disk(100, BUDGET=1):
            with worker.lock(in_use / "lock"):
                worker.clean()
            self.assertEqual(self.left(in_use, recent), [True, False])
            worker.clean()
        self.assertEqual(self.left(in_use), [False])

    def test_what_workspaces_share_counts_once(self):
        def clone(source, target):
            subprocess.run(["cp", "-c", source, target], check=True)

        for copy in (os.link, clone) if sys.platform == "darwin" else (os.link,):
            store = self.folder(worker.SHARED, "store-2027-01")
            for n in range(20):
                (store / str(n)).write_bytes(os.urandom(2**20))
            slots = [self.warm(name, megabytes=1, used=n) for n, name in enumerate("abcd")]
            packs = slots[0] / "src" / ".git" / "objects" / "pack"
            packs.mkdir(parents=True)
            (packs / "pack-1.pack").write_bytes(os.urandom(4 * 2**20))
            os.utime(slots[0], (time.time() - 2000,) * 2)
            worker.clean()  # Counts the store and the packs before anything links them.
            for n, slot in enumerate(slots[1:]):
                (slot / "node_modules").mkdir()
                for package in store.glob("[0-9]*"):
                    copy(package, slot / "node_modules" / package.name)
                os.link(packs / "pack-1.pack", slot / "pack-1.pack")
                os.utime(slot, (time.time() - 900 + n,) * 2)
            with patch.object(worker, "BUDGET", 50 * 2**20):
                used = worker.clean()
            self.assertEqual(self.left(*slots), [True] * 4, copy)
            self.assertAlmostEqual(used / 2**20, 28, delta=1)  # 20 in the store, 1 in each workspace and 4 of Git.
            with patch.object(worker, "BUDGET", 26.5 * 2**20):
                self.assertLess(worker.clean(), 26.5 * 2**20)
            self.assertEqual(self.left(*slots), [False, False, True, True], copy)
            for path in (*slots[2:], store):
                worker.delete(path)

    def test_a_full_disk_takes_workspaces_first_then_what_all_jobs_share(self):
        old, recent = self.warm("a", megabytes=2), self.warm("b", megabytes=2, used=1)
        store, downloads = (self.folder(worker.SHARED, name, megabytes=2, used=n) for n, name in enumerate(("store-2027-01", "downloads")))
        with self.disk(10, TRIM_BELOW=4):
            worker.clean()
            self.assertEqual(self.left(old, recent, store, downloads), [False, True, True, True])
        with self.disk(10, MIN_FREE=9, TRIM_BELOW=9, BUDGET=1):
            with self.held(store, downloads):
                worker.clean()
            self.assertEqual(self.left(recent, store, downloads), [False, True, True])
        for needed, left in ((7, [False, True]), (9, [False, False])):
            with self.disk(10, MIN_FREE=needed, TRIM_BELOW=9):
                worker.clean()
            self.assertEqual(self.left(store, downloads), left)

    def test_jobs_share_one_store_and_one_folder_of_downloads(self):
        script = 'echo "$pnpm_config_store_dir"'
        code, first = self.run_fleet(script)
        self.assertEqual(code, 0, first)
        self.wait_for_cleanups()
        before = time.time() - 1000
        for folder in worker.SHARED.iterdir():
            os.utime(folder, (before, before))
        self.assertEqual(self.run_fleet(script, clean=True)[1].splitlines()[-1], first.splitlines()[-1])
        self.assertEqual(sorted(path.name[:-9] for path in worker.SHARED.iterdir()), ["downloads", time.strftime("store-%G-%V")])
        self.assertTrue(all(path.stat().st_mtime > before + 1 for path in worker.SHARED.iterdir()))  # So neither counts as unused.
        with patch.object(worker.time, "strftime", lambda *_: "2030-01"):
            self.assertIn("/store-2030-01-", self.run_fleet(script)[1])

    def test_caches_of_pull_request_jobs_stay_while_one_runs_and_go_at_their_limits(self):
        caches = self.caches(npm=3, pnpm=5, bazel_disk=7)
        job = self.root / "jobs" / "j1.aaaaaaaa"
        job.mkdir(parents=True)
        (job.parent / "left by a killed job").mkdir()  # Nobody uses it, so it is no job.
        with patch.object(worker, "SMALL", True), self.disk(100, CACHE_CAP=4, BAZEL_CAP=8):
            markers = [(cache / worker.READY).stat().st_ino for cache in caches]
            with self.held(job):
                worker.clean()
                self.assertEqual([(cache / worker.READY).stat().st_ino for cache in caches], markers)  # Never away for a moment.
            worker.clean()
            self.assertEqual(self.left(*caches), [True, False, True])
            (caches[2] / "more").write_bytes(os.urandom(2 * 2**20))
            (worker.ROOT / "sizes.json").unlink()  # An hour later
            worker.clean()
            self.assertEqual(self.left(*caches), [True, False, False])
            with patch.object(worker, "BUDGET", 2**20):
                worker.clean()
        self.assertEqual(self.left(*caches), [False] * 3)

    def test_a_pull_request_job_that_starts_meanwhile_keeps_its_caches(self):
        cache, = self.caches(npm=5)
        original, seen = os.unlink, []

        def unlink(name, **options):
            if name == worker.READY and not seen:  # mac-job.sh opens its folder and then looks for the marker.
                (self.root / "jobs" / "j1").mkdir(parents=True)
                self.addCleanup(os.close, os.open(self.root / "jobs" / "j1", os.O_RDONLY))
                seen.append(worker.is_ready(cache))
            original(name, **options)

        with patch.object(os, "unlink", unlink):
            self.clean(SMALL=True, CACHE_CAP=2**20)
        self.assertEqual(seen, [True])
        self.assertTrue(worker.is_ready(cache) and (cache / "content").exists())

    def test_the_caches_of_linux_jobs_are_not_the_clean_ups_business(self):
        cache, = self.caches(bazel_base=5)
        slot = self.warm("repo")
        with patch.object(worker, "SMALL", False), self.disk(100, BUDGET=4):
            worker.clean()
            self.assertEqual(self.left(slot), [True])  # They do not count toward its budget either.
        with patch.object(worker, "SMALL", False), self.disk(1, CACHE_CAP=1, BUDGET=1, MIN_FREE=9, TRIM_BELOW=9):
            worker.clean()
            self.assertEqual(self.left(cache), [True])
            (cache / worker.READY).unlink()  # The job script gives up a base like this.
            job = self.root / "jobs" / "j1"
            job.mkdir(parents=True)
            with self.held(job):  # There is always one on ubuntu-main.
                worker.clean()
            self.assertEqual(self.left(cache), [False])

    def test_what_a_job_adds_counts_at_the_next_clean_up(self):
        slot, other = self.warm("a"), self.warm("b")
        now = (time.time() // 3600) * 3600 + 100

        def used(minutes):
            with patch.object(worker.time, "time", lambda: now + minutes * 60):
                return round(worker.clean() / 2**20)

        with patch.object(worker, "MAX_AGE", float("inf")):
            self.assertEqual(used(0), 0)
            (slot / "content").write_bytes(os.urandom(2 * 2**20))
            os.utime(slot, (now, now))  # As a job does when it ends.
            self.assertEqual(used(1), 2)
            with worker.lock(other / "lock"):  # A job that still runs is counted again every quarter of an hour.
                used(2)
                (other / "content").write_bytes(os.urandom(3 * 2**20))
                self.assertEqual(used(3), 2)
                self.assertEqual(used(20), 5)

    def test_a_clean_up_outlives_its_job_and_holds_nothing_of_it(self):
        older = self.warm("repo", used=-worker.MAX_AGE)
        blocked = worker.lock(worker.ROOT / "cleanup.lock")  # Keeps the clean-up waiting until the job has gone.
        reader, writer = os.pipe()
        job = os.fork()
        if not job:
            try:
                os.close(reader)
                blocked.close()
                os.setsid()  # xyOps starts each job in a session of its own.
                for stream in (1, 2):
                    os.dup2(writer, stream)
                os.close(writer)
                kept = worker.lock(worker.ROOT / "kept.lock")
                with kept, worker.workspace("other", False) as slot:
                    print(slot, flush=True)
            finally:
                os._exit(0)
        os.close(writer)
        with open(reader) as output:
            slot = Path(output.readline().strip())
            closed = Thread(target=output.read, daemon=True)
            closed.start()
            closed.join(60)
            self.assertFalse(closed.is_alive(), "xyOps waits for the job's output to close")
        os.waitpid(job, 0)
        with suppress(ProcessLookupError):
            os.killpg(job, signal.SIGKILL)  # What is left of the session goes too.
        self.assertFalse(worker.in_use(slot, worker.processes()))
        self.assertTrue(worker.lock(worker.ROOT / "kept.lock", wait=False))
        self.assertTrue(older.exists())
        blocked.close()
        self.assert_goes(older)
        worker.lock(worker.ROOT / "cleanup.lock").close()  # It has finished with the folder of this test.

    def test_a_job_makes_room_before_it_starts_or_says_what_is_missing(self):
        old = self.warm("old", megabytes=2)
        with self.disk(5, MIN_FREE=4, TRIM_BELOW=4):
            code, log = self.run_fleet()
            self.assertEqual(code, 0, log)
            self.assertFalse(old.exists())
            self.wait_for_cleanups()
        with patch.multiple(worker, free_space=lambda: 21.4 * worker.GIB, MIN_FREE=40 * worker.GIB), \
                self.assertRaisesRegex(worker.WorkerError, r"has 21\.4 GiB free and a job needs 40.* fleet data takes 0\.0 GiB"):
            self.run_fleet(f"touch {self.root}/ran")
        self.assertFalse((self.root / "ran").exists())

    @skipUnless("Microsoft" not in os.uname().release, "WSL1 does not enforce the limit that stands for a full disk")
    def test_a_clean_up_needs_no_space(self):
        """The kernel refuses each write to a file, as on a full disk, and the log is such a file too."""
        older, newer, closed = self.warm("repo"), self.warm("repo", used=1), self.warm("c" * 64, branches=["topic"])

        def clean(request):
            """Return whether it reports success."""
            child = os.fork()
            if not child:
                code = 1
                try:
                    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
                    with (self.root / "log").open("w") as log, redirect_stdout(log):
                        worker.clean_on_request(request)
                        code = 0
                finally:
                    os._exit(code)
            return os.waitpid(child, 0)[1] == 0

        self.assertTrue(clean(""))
        self.assertEqual(self.left(older, newer, closed), [False, True, True])
        # It cannot keep the list of closed branches, so it fails and the bridge sends the list again.
        self.assertFalse(clean(json.dumps({"c" * 64: {"topic": time.time()}})))
        self.assertEqual(self.left(newer, closed), [True, False])

    def test_a_folder_that_cannot_be_marked_is_not_left_behind(self):
        worker.make_folders()
        with patch.object(Path, "write_text", side_effect=OSError("No space left on device")), self.assertRaises(OSError):
            worker.create(worker.SHARED, "store")
        self.assertEqual(list(worker.SHARED.iterdir()), [])

    @contextmanager
    def volume(self, place, megabytes=64):
        image = self.root / f"{place.name}.dmg"
        place.mkdir(parents=True)
        subprocess.run(["hdiutil", "create", "-size", f"{megabytes}m", "-fs", "APFS", "-volname", "fleet-test", "-quiet", image], check=True)
        subprocess.run(["hdiutil", "attach", "-nobrowse", "-quiet", "-mountpoint", place, image], check=True)
        try:
            yield place
        finally:
            self.wait_for_cleanups()
            subprocess.run(["hdiutil", "detach", "-force", "-quiet", place], check=True)

    @skipUnless(sys.platform == "darwin", "needs hdiutil")
    def test_a_job_starts_on_a_disk_without_a_free_byte(self):
        with self.volume(self.root / "disk") as disk, \
                patch.multiple(worker, **{name: disk / path for name, path in PLACES.items()}):
            slots = [self.warm(name, megabytes=5, used=n) for n, name in enumerate("abc")]
            worker.clean()
            for size in (2**20, 4096, 1):
                with suppress(OSError), (disk / f"fill{size}").open("wb", buffering=0) as file:
                    while True:
                        file.write(b"x" * size)
            with patch.multiple(worker, MIN_FREE=10 * 2**20, TRIM_BELOW=10 * 2**20), redirect_stdout(StringIO()):
                self.assertLess(worker.free_space(), worker.MIN_FREE)
                with worker.workspace("job", False) as slot:
                    (slot / "file").write_bytes(b"x" * 2**20)
                self.wait_for_cleanups()
            self.assertEqual(self.left(*slots), [False, False, True])

    @skipUnless(sys.platform == "darwin", "needs hdiutil")
    def test_files_with_the_same_number_on_two_volumes_both_count(self):
        with self.volume(self.root / "cache") as caches, self.volume(self.root / ".cache" / "fleet"):
            (caches / "repo").mkdir()
            store, cache = self.folder(worker.SHARED, "store-2027-01"), self.folder(caches / "repo", "npm")
            for folder in (store, cache):
                for n in range(20):
                    (folder / f"f{n}").write_bytes(os.urandom(2**20))
                    os.link(folder / f"f{n}", folder / f"g{n}")
            # Volumes number their files alike. This makes sure that these two do.
            with patch.multiple(worker, SMALL=True, file_data=lambda path, _: (Path(path).name[1:], 2)):
                self.assertAlmostEqual(worker.clean() / 2**20, 40, delta=1)

    @skipUnless(sys.platform == "darwin", "needs hdiutil")
    def test_a_volume_mounted_in_a_workspace_is_neither_counted_nor_emptied(self):
        slot = self.warm("repo")
        with self.volume(slot / "mounted") as mounted:
            (mounted / "file").write_bytes(os.urandom(30 * 2**20))
            self.assertLess(worker.clean(), 2**20)
            with self.assertRaisesRegex(OSError, "volume"):
                worker.delete(slot)
            self.assertEqual((mounted / "file").stat().st_size, 30 * 2**20)

    def test_workspaces_of_a_closed_pull_request_go_even_if_one_was_in_use(self):
        gone, shared, open_, later = (self.warm(f"{n}" * 64, branches=names) for n, names in enumerate(
            (["closed"], ["closed", "main"], ["open"], ["closed"])))
        elsewhere = self.warm("e" * 64, branches=["closed"])
        repositories = [slot.name[:-9] for slot in (gone, shared, open_, later)]
        in_use = self.warm("f" * 64, branches=["closed"])
        os.utime(later / "branches")  # A job began after the pull request closed.
        closed = {repo: {"closed": time.time() - 500} for repo in [*repositories, "f" * 64]}
        with redirect_stdout(StringIO()) as log:
            with worker.lock(in_use / "lock"):
                worker.clean_on_request(json.dumps(closed))
            self.assertEqual(self.left(gone, shared, open_, later, in_use, elsewhere), [False, True, True, True, True, True])
            worker.clean_on_request("")  # The schedule brings no list.
        self.assertEqual(self.left(in_use), [False])
        self.assertRegex(log.getvalue(), rf"before: 6 workspaces, in use: {in_use.name[-8:]}; 0 folders to delete; without the fleet's mark: none; .*\n"
                                         rf"deleted {gone}\n.*after: 5 workspaces.*GiB free")

    def test_a_job_records_its_branch(self):
        git(self.src, "branch", "-M", "topic/one")
        self.run_fleet()
        branches = self.workspaces()[0].parent / "branches"
        self.assertEqual(branches.read_text(), "topic/one\n")
        git(self.src, "branch", "-M", "other")
        self.run_fleet()
        self.assertEqual(branches.read_text(), "other\ntopic/one\n")

    def test_what_a_job_leaves_while_another_clean_up_runs_goes_without_a_later_job(self):
        old = self.warm("repo", used=-worker.MAX_AGE)
        running = worker.lock(worker.ROOT / "cleanup.lock")  # It has already listed what to delete.
        with worker.workspace("other", False):
            pass
        time.sleep(0.5)  # The job's own clean-up has started, and must not give up.
        self.assertEqual(self.left(old), [True])
        running.close()
        self.wait_for_cleanups()
        self.assertEqual(self.left(old), [False])

    def test_one_clean_up_at_most_waits_for_the_running_one(self):
        left = self.folder(worker.TEMPORARY[0], "left", ready=False)
        running = worker.lock(worker.ROOT / "cleanup.lock")
        for _ in range(6):  # As jobs do that end.
            worker.clean_in_background()
        waiting = set(self.forked)
        for _ in range(2400):
            waiting = {process for process in waiting if not os.waitpid(process, os.WNOHANG)[0]}
            if len(waiting) == 1:
                break
            time.sleep(0.05)
        self.assertEqual(len(waiting), 1)
        self.assertIsNone(worker.lock(worker.ROOT / "waiting.lock", wait=False))
        running.close()
        os.waitpid(waiting.pop(), 0)
        self.assertFalse(left.exists())
        count = worker.count

        def others_can_wait(known):
            worker.lock(worker.ROOT / "waiting.lock", wait=False).close()
            return count(known)

        with patch.object(worker, "count", others_can_wait):  # Before it looks at anything.
            worker.clean(turn=worker.lock(worker.ROOT / "waiting.lock"))

    def test_the_start_of_a_job_script_begins_no_clean_up_beside_a_running_one(self):
        worker.make_folders()
        (self.root / ".cache" / "xyops-fleet").symlink_to(worker.ROOT)
        source, begun = self.script().replace('"xyops-ci"', f'"{getpass.getuser()}"'), self.root / "begun"
        begins = "def clean_in_background():\n"
        self.assertEqual(source.count(begins), 1)
        source = source.replace(begins, f"{begins}    Path({str(begun)!r}).touch()\n")
        left = self.folder(worker.TEMPORARY[0], "left", ready=False)
        for busy in (True, False):
            running = worker.lock(worker.ROOT / "cleanup.lock") if busy else None
            subprocess.run([sys.executable, "-c", source, "clean"], env={**os.environ, "HOME": str(self.root)}, check=True)
            self.assertEqual(begun.exists(), not busy)
            if running:
                running.close()
        self.assert_goes(left)
        worker.lock(worker.ROOT / "cleanup.lock").close()  # It has finished with the folder of this test.

    def test_clean_ups_and_jobs_at_once_keep_every_workspace_in_use(self):
        original = worker.delete

        def slow(folder):
            time.sleep(0.02)
            original(folder)

        for n in range(8):
            self.warm(f"old{n % 2}", used=n)

        def job(n):
            with worker.workspace(f"repo{n % 2}", False) as slot:
                (slot / worker.READY).touch()
                (slot / f"marker{n}").touch()
                time.sleep(0.05)
                self.assertTrue((slot / f"marker{n}").exists())

        def start(work, *args):
            """Processes, as in reality. A thread must not fork, and each job forks its clean-up."""
            process = os.fork()
            if process:
                return process
            code = 1
            try:
                self.forked.clear()
                work(*args)
                self.wait_for_cleanups()
                code = 0
            except Exception:
                traceback.print_exc()
            finally:
                os._exit(code)

        with patch.object(worker, "delete", slow), redirect_stdout(StringIO()):
            started = [*(start(job, n) for n in range(8)), *(start(worker.clean) for _ in range(2))]
            self.assertEqual([os.waitpid(process, 0)[1] for process in started], [0] * 10)
            worker.clean()
        names = sorted(path.name[:-9] for path in worker.WORKSPACES.iterdir())
        self.assertEqual(names, ["old0", "old1", "repo0", "repo1"])

    # A folder without the ready marker is never used, and it is always deleted in the end.

    def test_wherever_a_deletion_is_killed_no_job_uses_the_rest_and_the_next_clean_up_deletes_it(self):
        for step in range(1, 7):
            slot, store, cache = self.warm("repo"), self.folder(worker.SHARED, "store"), self.folder(self.root / "cache" / "repo", "npm")
            for folder in (slot, store, cache):
                (folder / "deep").mkdir()
                for n in range(3):
                    (folder / "deep" / str(n)).touch()
                child = os.fork()
                if not child:
                    original, calls = os.unlink, []

                    def unlink(*args, **options):
                        calls.append(original(*args, **options))
                        if len(calls) == step:
                            os.kill(os.getpid(), signal.SIGKILL)

                    with patch.object(os, "unlink", unlink):
                        worker.delete(folder)
                    os._exit(0)
                os.waitpid(child, 0)
                self.assertFalse(worker.is_ready(folder), step)
            self.assertNotEqual(worker.shared("store"), store)
            with worker.workspace("repo", False) as used:
                self.assertNotEqual(used, slot)
            self.wait_for_cleanups()
            self.clean()
            # The mark goes right before the folder itself. A kill in between leaves an empty one, which is nobody's.
            self.assertEqual([folder.exists() and list(folder.iterdir()) for folder in (slot, store, cache)], [False, *[False if step < 6 else []] * 2])
            for folder in (store, cache) if step == 6 else ():
                folder.rmdir()

    def test_garbage_goes_from_every_place_and_what_is_ready_stays(self):
        ready, garbage = self.every_kind(used=1), self.every_kind(ready=False)
        said = self.clean()
        self.assertEqual(self.left(*ready[:2], *garbage), [True] * 2 + [False] * 7)
        self.assertEqual(sorted(re.findall("deleted (.*)", said)), sorted(map(str, garbage)))

    # The fleet deletes only what carries its own mark.

    def test_a_name_is_never_enough_to_delete_a_folder(self):
        def no_mark(folder):
            (folder / worker.OWNER).unlink()

        def other_text(folder):
            (folder / worker.OWNER).write_text("somebody else's")

        def link(folder):
            (folder / worker.OWNER).rename(self.root / "mark")
            (folder / worker.OWNER).symlink_to(self.root / "mark")

        def pipe(folder):
            (folder / worker.OWNER).unlink()
            os.mkfifo(folder / worker.OWNER)

        def copied(folder):
            (folder / worker.OWNER).write_text(worker.mark_text(folder.with_name("another")))

        def no_path(folder):
            (folder / worker.OWNER).write_text(worker.MARK + "\n")

        def begun(folder):  # Beside a person's file this proves nothing.
            (folder / worker.OWNER).write_text("")

        def unreadable(folder):
            (folder / worker.OWNER).chmod(0)

        def folder_(folder):
            (folder / worker.OWNER).unlink()
            (folder / worker.OWNER).mkdir()

        def binary(folder):
            (folder / worker.OWNER).write_bytes(b"\xff" * 300)

        for change in (no_mark, other_text, link, pipe, copied, no_path, begun, unreadable, folder_, binary):
            folders = self.every_kind(ready=False, used=-worker.MAX_AGE)
            for folder in folders:
                change(folder)
            with self.disk(1, MIN_FREE=9, TRIM_BELOW=9, BUDGET=1):
                self.assertEqual(self.clean(), "")
            self.assertEqual(self.left(*folders), [True] * 7, change)
            for folder in folders:
                with self.assertRaises(OSError):
                    worker.delete(folder)
                self.assertTrue((folder / "content").exists())

    def test_a_marked_folder_of_another_account_stays(self):
        folders = self.every_kind(ready=False)
        with patch.object(os, "geteuid", lambda: os.getuid() + 1):
            self.assertEqual(self.clean(), "")
        self.assertEqual(self.left(*folders), [True] * 7)

    def test_folders_of_older_versions_go_only_if_someone_asks_for_each(self):
        worker.make_folders()
        names = (".cache/fleet/workspaces", ".cache/fleet/retired", ".cache/fleet/pnpm-stores", "cache/repo/bazel-disk",
                 "tmp/fleet-evidence-20270101", "jobs/j1.AAAA")
        old, retired, stores, cache, other, job = folders = [self.root / name for name in names]
        for folder in folders:
            (folder / "deep").mkdir(parents=True)
        (old / "repo-old00000").mkdir()
        (old / "repo-old00000" / "lock").touch()

        def mark(request):
            with redirect_stdout(StringIO()) as log:
                worker.mark_old_folders(request)
            return log.getvalue()

        self.assertRegex(self.summary(), f"without the fleet's mark: 3 in {worker.ROOT}, 1 in {other.parent}, 1 in {job.parent}, 1 in {cache.parent};")
        listed = mark("")
        self.assertEqual(sorted(re.findall(r"(?m)^\? (.*)  # \d+\.\d GiB, last used \d{4}-\d\d-\d\d$", listed)), sorted(map(str, folders)))
        request = "".join(line.replace("?", "keep" if str(cache) in line else "?" if str(other) in line else "delete", 1)
                          for line in listed.splitlines(True)) + f"delete {self.root}\ndelete {worker.WORKSPACES}\n"
        with worker.lock(old / "repo-old00000" / "lock"), self.assertRaisesRegex(worker.WorkerError, "old script still runs"):
            mark(request)
        self.assertFalse(any(map(worker.marked, folders)))
        with self.process_in(job), patch.object(worker, "SMALL", False):
            log = mark(request)
        self.assertIn(f"skipped {job}: a process uses it", log)
        self.assertIn(f"skipped {self.root}: not in the list", log)
        self.assertIn(f"skipped {worker.WORKSPACES}: not in the list", log)
        self.assertEqual(self.left(old, retired, stores, cache, other, job), [False, False, False, True, True, True])
        self.assertTrue(worker.marked(cache) and worker.is_ready(cache) and not worker.marked(other))
        self.assertEqual(sorted(re.findall("deleted (.*)", log)), sorted(map(str, (old, retired, stores))))

    def summary(self, request=""):
        with redirect_stdout(StringIO()) as log:
            worker.clean_on_request(request)
        return log.getvalue()

    def test_the_summary_counts_what_should_go_and_what_nobody_marked(self):
        left = [self.folder(worker.TEMPORARY[0], "left", ready=False) for _ in range(3)]
        old = [self.root / "jobs" / name for name in ("a", "b", "c")]
        for folder in old:
            folder.mkdir(parents=True)
        self.warm("repo")

        def counts():
            return re.findall(r"(\d+) folders to delete; without the fleet's mark: (.*?);", self.summary())

        with self.process_in(left[0]), self.process_in(old[0]):
            with patch.object(worker, "delete", side_effect=OSError("stuck")):
                self.assertEqual(counts(), [("2", f"2 in {old[0].parent}")] * 2)
            self.assertEqual(counts(), [(number, f"2 in {old[0].parent}") for number in "20"])
        self.assertEqual(counts(), [(number, f"3 in {old[0].parent}") for number in "10"])
        shutil.rmtree(old[0].parent)
        self.assertEqual(counts(), [("0", "none")] * 2)

    def test_a_cache_changes_hands_only_while_no_pull_request_job_runs(self):
        cache, job = self.root / "cache" / "repo" / "npm", self.root / "jobs" / "j1"
        for folder in (cache, job):
            folder.mkdir(parents=True)
        (cache / "file").touch()

        def mark(answer):
            with redirect_stdout(StringIO()) as log, patch.object(worker, "SMALL", True):
                worker.mark_old_folders(f"{answer} {cache}")
            return log.getvalue()

        for answer, before, after in (("keep", False, True), ("unmark", True, False)):
            with self.held(job):
                self.assertIn("a pull request job runs", mark(answer))
                self.assertEqual((worker.marked(cache), worker.is_ready(cache)), (before, before))
            self.assertIn(f"{answer} {cache}", mark(answer))
            self.assertEqual((worker.marked(cache), worker.is_ready(cache)), (after, after))
        self.assertEqual([path.name for path in cache.iterdir()], ["file"])
        self.assertIn("not in the list", mark("unmark"))
        mark("keep")
        (cache / worker.READY).unlink()  # A clean-up has begun to delete it, so no launcher may use it.
        with patch.object(worker, "clean_on_request", lambda _: None):
            self.assertIn("not in the list", mark("unmark"))

    def test_a_copy_or_a_moved_folder_is_not_the_fleets(self):
        place = worker.TEMPORARY[0]
        for command in ("cp -R {0} {1}", "cp -a {0} {1}", "mv {0} {1}", "mkdir {1} && tar -C {0} -cf - . | tar -C {1} -xf -"):
            for ready in (True, False):
                folder, copy = self.folder(place, "xyops-abcdefgh", ready=ready), place / "fleet-evidence-20270102"
                subprocess.run(["sh", "-c", command.format(folder, copy)], check=True)
                with self.disk(1, MIN_FREE=9, TRIM_BELOW=9, BUDGET=1):
                    worker.clean()
                self.assertTrue((copy / "content").exists(), command)
                self.assertFalse(folder.exists() and not ready, command)
                with self.assertRaises(OSError):
                    worker.delete(copy)
                shutil.rmtree(copy)

    def test_a_folder_whose_mark_was_only_begun_goes_and_is_never_used(self):
        for ready in (False, True):  # A cache is ready before it is marked.
            folders = self.every_kind(ready=ready)
            for folder in folders:
                for file in ("content", "lock"):
                    (folder / file).unlink(missing_ok=True)
                (folder / worker.OWNER).write_text("")
                self.assertFalse(worker.is_ready(folder))
            with worker.workspace("repo", False, lambda _: [worker.shared("downloads")]) as (slot, downloads):
                self.assertNotIn(slot, folders)
                self.assertNotIn(downloads, folders)
            self.wait_for_cleanups()
            self.clean()
            self.assertEqual(self.left(*folders), [False] * 7)

    def test_only_old_and_unused_jobs_of_t3_code_need_no_mark(self):
        """Its linux.sh makes `~/jobs/t3code-JOB.XXXXXX`. An ID of xyOps has 16 characters. A full disk has no room for a mark."""
        jobs = self.root / "jobs"
        names = ("t3code-jmyeb7v0wqchaaaa.Z7DGFW", "t3code-jmyeb7v0wqchbbbb.ABCDEF", "t3code-jmyeb7v0wqchcccc.ABCDEF", "jmyeb7v0wqchdddd.ABCD",
                 "notes", "t3code-notes", "my-t3code-jmyeb7v0wqchaaaa.ABCDEF", "t3code-notes.backup", "t3code-evidence.folder",
                 "t3code-jmyeb7v0wqchaaa.ABCDEF", "t3code-jmyeb7v0wqchaaaaa.ABCDEF", "t3code-jmyeb7v0wqchAAAA.ABCDEF",
                 "t3code-jmyeb7v0wqchaaaa.ABCDEFG", "t3code-jmyeb7v0wqchaaaa.ABC_EF", "t3code-manual.ABCDEF")
        outside = self.outside("store")
        for name in names:
            (jobs / name / "src").mkdir(parents=True)
            os.link(outside / "keep" / "file", jobs / name / "src" / "hard-link")
            os.utime(jobs / name, (time.time() - (2.9 if "cccc" in name else 4) * 3600,) * 2)
        elsewhere = worker.TEMPORARY[0] / names[0]
        elsewhere.mkdir()
        os.utime(elsewhere, (1, 1))
        with self.assertRaises(OSError):
            worker.delete(elsewhere)
        self.assertTrue(elsewhere.exists())
        mine = os.geteuid()
        with patch.object(os, "geteuid", lambda: mine + 1):
            self.assertEqual(worker.may_go(), [])
        with patch.object(worker, "delete", side_effect=OSError("stuck")):
            self.assertRegex(self.summary(), f"(?s)before: .* 2 folders to delete;.*{names[0]} stays for now: OSError: stuck.*after: .* 2 folders to delete;")
        with self.process_in(jobs / names[1] / "src"), patch.object(worker, "mark", side_effect=OSError("No space left on device")):
            self.clean()
            self.assertEqual(self.left(*(jobs / name for name in names)), [False, *[True] * 14])
            self.assertEqual(oct((outside / "keep" / "file").stat().st_mode)[-3:], "444")
        self.clean()
        self.assertEqual(self.left(*(jobs / name for name in names)), [False, False, *[True] * 13])

    # Nothing outside can be deleted, whatever links and names a job leaves.

    def outside(self, name):
        """A folder that is not the fleet's, with a read-only file and folder, and a file that anyone could delete."""
        folder = self.root / "outside" / name
        (folder / "keep").mkdir(parents=True)
        (folder / "file").write_text("keep")
        (folder / "keep" / "file").write_text("keep")
        (folder / "keep" / "file").chmod(0o444)
        (folder / "keep").chmod(0o555)
        return folder

    def assert_intact(self, *folders):
        for folder in folders:
            file = folder / "keep" / "file"
            self.assertTrue(file.exists() and (folder / "file").exists(), folder.name)
            self.assertEqual([oct(path.stat().st_mode & 0o777) for path in (file, file.parent)], ["0o444", "0o555"])

    def test_a_wrong_home_folder_stops_the_script_before_it_changes_anything(self):
        home = self.root / "home"
        (home / ".cache").mkdir(parents=True)
        (home / "cache" / "repo" / "npm").mkdir(parents=True)
        worker.mark(home / "cache" / "repo" / "npm")
        link = home / ".cache" / "xyops-fleet"

        def start(value):
            environment = {"PATH": os.environ["PATH"], "PYTHONDONTWRITEBYTECODE": "1", "data_clean": "", **({} if value is None else {"HOME": value})}
            return subprocess.run([sys.executable, "-c", self.script()], cwd=home, env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

        for value, target in ((None, None), ("", None), ("cache/..", None), (str(home), home), (str(home), home.parent), (str(home), "/")):
            if target:
                link.symlink_to(target)
            before = sorted(self.root.rglob("*"))
            result = start(value)
            self.assertEqual((result.returncode, result.stdout), (1, b""))
            self.assertRegex(result.stderr.decode(), r"\Afleet worker: .*Nothing was changed\n\Z")
            self.assertEqual(sorted(self.root.rglob("*")), before)
            if target:
                link.unlink()

    def test_a_linked_fleet_folder_is_used_where_it_is(self):
        home, disk = self.root / "home", self.root / "disk"
        (home / ".cache").mkdir(parents=True)
        disk.mkdir()
        (home / ".cache" / "xyops-fleet").symlink_to(disk)
        with patch.dict(os.environ, HOME=str(home)):
            self.assertEqual(worker.fleet_root(), (home, disk))

    def test_a_place_that_becomes_a_link_after_the_check_cannot_redirect_a_deletion(self):
        original = worker.places
        for folder in self.every_kind():
            outside = self.outside(folder.name)
            shutil.copy(folder / worker.OWNER, outside)
            place, moved = folder.parent, folder.parent.with_name("moved")

            def places():
                found = original()
                place.rename(moved)
                place.symlink_to(outside.parent)
                return found

            with patch.object(worker, "places", places), self.assertRaises(OSError):
                worker.delete(folder)
            self.assert_intact(outside)
            place.unlink()
            moved.rename(place)

    def test_no_link_leads_a_clean_up_out_of_its_places(self):
        places = {folder.parent: folder for folder in self.every_kind(used=-worker.MAX_AGE)}
        outside = []
        for place, folder in places.items():
            outside.append(self.outside(f"{len(outside)}"))
            shutil.copy(folder / worker.OWNER, outside[-1])
            (place / "link-00000000").symlink_to(outside[-1])
        slot = places[worker.WORKSPACES]
        (slot / "read-only").mkdir()
        (slot / "read-only" / "link").symlink_to(outside[0])
        os.link(outside[0] / "keep" / "file", slot / "read-only" / "hard-link")
        (slot / "unreadable").mkdir()
        (slot / "unreadable" / "file").touch()
        (slot / "read-only").chmod(0o500)
        (slot / "unreadable").chmod(0)
        for path in (outside[0], worker.ROOT, slot / "read-only", worker.WORKSPACES / ".." / ".."):
            with self.assertRaises(OSError):
                worker.delete(path)
        with patch.object(worker, "SMALL", True), self.disk(1, MIN_FREE=9, TRIM_BELOW=9, BUDGET=1):
            worker.clean()
        self.assertEqual(self.left(*(places[place] for place in (worker.WORKSPACES, worker.SHARED))), [False] * 2)
        self.assert_intact(*outside)
        with worker.workspace("link", False) as used:
            self.assertFalse(used.is_symlink())

    def test_a_link_where_the_caches_should_be_is_not_entered(self):
        cache, = self.caches(npm=5)
        (self.root / "cache").rename(self.root / "elsewhere")
        (self.root / "cache").symlink_to(self.root / "elsewhere")
        slot = self.warm("repo")
        with patch.object(worker, "SMALL", True), self.disk(100, BUDGET=4, CACHE_CAP=1):
            worker.clean()
            self.assertEqual(self.left(slot, self.root / "elsewhere" / "repo" / "npm" / "content"), [True, True])
            with self.assertRaises(PermissionError):
                worker.delete(cache)
            (self.root / "cache").unlink()
            (self.root / "elsewhere").rename(self.root / "cache")
            worker.clean()
        self.assertEqual(self.left(cache), [False])

    def test_a_thousand_nested_folders_go(self):
        """Nothing recurses, whatever Python's limit is, and launchd starts the schedule with a limit of 256 open files.

        800 folders, because a run that is killed leaves them, and `shutil.rmtree` in an older client fails at about 1,000.
        """
        nested, other = (self.folder(worker.TEMPORARY[0], "left", ready=False, used=at) for at in range(2))
        with chdir(nested):
            os.mkdir("d")
            for _ in range(800):  # From the inside out, because WSL1 takes longer for each level of a path.
                os.mkdir("outer")
                os.rename("d", "outer/d")
                os.rename("outer", "d")
        os.utime(nested, (1, 1))
        use, limits, recursion = worker.processes(), resource.getrlimit(resource.RLIMIT_NOFILE), sys.getrecursionlimit()
        use.sockets = None  # As in WSL1, where the clean-up looks for sockets in the folder itself.
        resource.setrlimit(resource.RLIMIT_NOFILE, (256, limits[1]))
        sys.setrecursionlimit(300)
        try:
            with patch.object(worker, "processes", lambda: use):
                self.assertNotIn("stays for now", self.clean())
        finally:
            sys.setrecursionlimit(recursion)
            resource.setrlimit(resource.RLIMIT_NOFILE, limits)
        self.assertEqual(self.left(nested, other), [False, False])

    def test_no_exception_about_one_folder_stops_the_rest(self):
        odd, stuck, other = self.warm("repo"), *(self.folder(worker.TEMPORARY[0], "left", ready=False, used=at) for at in range(2))
        (odd / "branches").write_bytes(b"\xff\n")
        original = worker.has_socket

        def has_socket(folder, use):
            if folder == stuck:
                raise RecursionError("too deep")
            return original(folder, use)

        with patch.object(worker, "has_socket", has_socket):
            self.assertIn(f"{stuck} stays for now: RecursionError: too deep\n", self.clean())
        self.assertEqual(self.left(odd, stuck, other), [True, True, False])

    def test_nothing_that_a_job_names_like_a_fleet_file_stops_a_clean_up_or_a_job(self):
        for make in (os.mkfifo, os.mkdir, lambda path: path.symlink_to(self.root / "target")):
            slots = [self.warm("repo", used=-worker.MAX_AGE, branches=["topic"]) for _ in range(3)]
            for at, (slot, name) in enumerate(zip(slots, ("branches", "snapshots", "lock"))):  # A job looks at the last one first.
                (slot / name).unlink(missing_ok=True)
                make(slot / name)
                os.utime(slot, (time.time() - 10 + at,) * 2)
            with worker.workspace("repo", False) as used:
                self.assertEqual(used, slots[1])
            os.utime(slots[2], (1, 1))
            done = Thread(target=worker.clean, daemon=True)
            done.start()
            done.join(60)
            self.assertFalse(done.is_alive(), make)
            self.wait_for_cleanups()
            self.assertEqual((self.left(slots[2]), len(self.workspaces())), ([False], 1))
            worker.delete(slots[1])
            self.assertFalse((self.root / "target").exists())

    # What is in use stays, and a process that nobody can look into counts as one that uses everything.

    @contextmanager
    def process_in(self, folder, code="pass"):
        """Run a process of this account that works in a folder, and then in `/` if `code` says so."""
        with subprocess.Popen([sys.executable, "-c", f"import ctypes, os, socket\n{code}\nprint(flush=True)\ninput()"], cwd=folder,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            process.stdout.readline()
            try:
                yield process
            finally:
                process.communicate(b"\n")

    socket = f"s{os.getpid()}"  # Every copy of this test that runs at the same time needs its own.
    uses = {
        "works there": "pass",
        "open file": "file = open('file', 'w'); os.chdir('/')",
        "open folder": "file = os.open('.', os.O_RDONLY); os.chdir('/')",
        "deleted file": "file = open('file', 'w'); os.unlink('file'); os.chdir('/')",
        "mapped file": "import _ctypes, shutil; shutil.copy(_ctypes.__file__, 'm.so'); ctypes.CDLL(folder + '/m.so'); os.chdir('/')",
        "socket": "s = socket.socket(socket.AF_UNIX); os.chdir('/'); s.bind(folder + '/SOCKET'); s.listen()".replace("SOCKET", socket),
        "socket bound by a relative path": "s = socket.socket(socket.AF_UNIX); s.bind('SOCKET'); s.listen(); os.chdir('/')".replace("SOCKET", socket),
    }

    def test_what_a_process_uses_stays_until_it_ends(self):
        for use, code in self.uses.items():
            left = self.folder(worker.TEMPORARY[0], "left", ready=False)
            neighbour = self.folder(worker.TEMPORARY[0], "left", ready=False)
            neighbour.rename(str(left)[:-1])
            worker.mark(Path(str(left)[:-1]))
            with self.subTest(use), self.process_in(left, f"folder = {str(left)!r}\n{code}"):
                self.clean()
                self.assertEqual(self.left(left / "content", Path(str(left)[:-1])), [True, False])
            self.clean()
            self.assertEqual(self.left(left), [False])

    def test_a_kernel_that_lists_no_sockets_is_asked_for_each(self):
        original = worker.processes

        def processes():
            use = original()
            use.sockets, use.paths = None, {path for path in use.paths if not path.endswith(f"/{self.socket}")}
            return use

        with patch.object(worker, "processes", processes):  # As WSL1.
            left = self.folder(worker.TEMPORARY[0], "left", ready=False)
            with self.process_in(left, self.uses["socket bound by a relative path"]):
                self.assertIn("has a socket in it", self.clean())
                self.assertTrue((left / "content").exists())
            self.assertTrue((left / self.socket).is_socket())
            self.clean()
            self.assertFalse(left.exists())

    def test_a_job_starts_in_a_new_workspace_while_a_process_uses_the_only_one(self):
        self.assertEqual(self.run_fleet()[0], 0)
        stuck = self.workspaces()[0].parent
        with self.process_in(stuck / "src"):
            for _ in range(2):  # The second job finds the new one warm.
                self.assertEqual(self.run_fleet("touch marker")[0], 0)
                _, new = sorted(self.workspaces(), key=lambda path: path.parent != stuck)
                self.assertTrue(stuck.exists())
                names = [path.name for path in worker.WORKSPACES.iterdir()]
                self.assertEqual(len(names), 2)
            self.assertFalse((stuck / "src" / "marker").exists())

    def test_if_nobody_can_tell_what_is_in_use_everything_stays_and_jobs_start(self):
        folders = self.every_kind(ready=False)
        slot = self.warm("other", used=-worker.MAX_AGE)
        with patch.object(worker, "processes", lambda: None):
            self.assertIn("a process hides what it uses", self.clean())
            with worker.workspace("other", False) as used:
                self.assertEqual(used, slot)
            self.wait_for_cleanups()
        self.assertEqual(self.left(*folders, slot), [True] * 8)

    @skipUnless(sys.platform == "linux", "only Linux lets a process hide from its own account")
    def test_a_process_that_hides_counts_as_use_and_a_zombie_does_not(self):
        left = self.folder(worker.TEMPORARY[0], "left", ready=False)
        zombie = subprocess.Popen(["true"])
        while Path(f"/proc/{zombie.pid}/stat").read_text().split()[2] != "Z":
            time.sleep(0.01)
        with self.process_in(left, "ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)") as process:
            with patch.object(Processes, "hidden", (process.pid, zombie.pid)):
                self.assertIsNone(worker.processes())
                self.clean()
                self.assertTrue(left.exists())
        with patch.object(Processes, "hidden", (zombie.pid,)):
            self.clean()
        self.assertFalse(left.exists())
        zombie.wait()

    @skipUnless(sys.platform == "linux", "only Linux refuses for a moment")
    def test_a_process_that_refuses_for_a_moment_does_not_hide(self):
        code = ("import threading; libc = ctypes.CDLL(None); libc.prctl(4, 0, 0, 0, 0); "
                "threading.Timer(0.6, libc.prctl, (4, 1, 0, 0, 0)).start(); os.chdir(folder)")
        left = self.folder(worker.TEMPORARY[0], "left", ready=False)
        with self.process_in("/", f"folder = {str(left)!r}\n{code}") as process, patch.object(Processes, "hidden", (process.pid,)):
            self.assertTrue(worker.in_use(left, worker.processes()))
            self.assertIsNotNone(worker.processes())

    @skipUnless(sys.platform == "darwin", "lsof answers on a Mac")
    def test_no_answer_from_lsof_counts_as_use(self):
        original = subprocess.run

        def answer(code=0, output=None):
            def run(args, **options):
                if "timeout" not in options:
                    raise AssertionError("lsof can wait for ever")
                if output is None and not code:
                    raise subprocess.TimeoutExpired(args, options["timeout"])
                return subprocess.CompletedProcess(args, code, output)
            return patch.object(subprocess, "run", run)

        for lsof, known in ((answer(), False), (answer(1, b"tREG\nn/a\n"), False), (answer(0, b""), False), (answer(0, b"tREG\nn/a\n"), True)):
            with lsof:
                self.assertEqual(worker.processes() is not None, known)
        with answer():  # A job starts then, and the lock decides.
            self.assertEqual(worker.workplaces().paths, set())
        self.assertIs(subprocess.run, original)

    def test_a_folder_that_a_job_script_marks_during_the_look_at_processes_stays(self):
        worker.make_folders()
        original, made = worker.processes, []

        def processes():
            use = original()
            if not made:  # The script opens its folder first, but after this look at all processes.
                made.append(self.folder(worker.TEMPORARY[0], "tdlinuxci", ready=False))
                self.addCleanup(os.close, os.open(made[-1], os.O_RDONLY))
            return use

        with patch.object(worker, "processes", processes):
            self.clean()
        self.assertEqual(self.left(*made), [True])

    def test_what_a_job_takes_after_the_look_at_processes_stays(self):
        original, slot = worker.processes, self.warm("repo", used=-worker.MAX_AGE)
        store = self.folder(worker.SHARED, "store", used=-worker.MAX_AGE)

        @contextmanager
        def change():  # By a job that has ended meanwhile.
            for folder in (slot, store):
                os.utime(folder)
            yield

        @contextmanager
        def job():
            with worker.workspace("repo", False, lambda _: [worker.shared("store")]) as held:
                self.assertEqual(held, (slot, store))
                yield

        for hold in (change(), self.held(slot, store), job()):
            for folder in (slot, store):
                os.utime(folder, (1, 1))
            began = []

            def processes():
                use = original()
                if not began:
                    began.append(hold)
                    hold.__enter__()
                return use

            with patch.object(worker, "processes", processes):
                self.clean(BUDGET=-1)
            self.assertEqual((began, self.left(slot, store), worker.is_ready(slot), worker.is_ready(store)), ([hold], [True, True], True, True))
            hold.__exit__(None, None, None)
            self.wait_for_cleanups()

    def test_what_a_job_holds_after_the_look_at_processes_stays_even_if_it_is_not_ready(self):
        original, left, held = worker.processes, self.folder(worker.TEMPORARY[0], "left", ready=False), []

        def processes():
            use = original()
            held.append(worker.hold(left))
            return use

        with patch.object(worker, "processes", processes):
            self.clean()
        self.assertEqual(self.left(left), [True])
        for file in held:
            os.close(file)
        self.clean()
        self.assertEqual(self.left(left), [False])

    def test_a_script_can_name_its_folder_through_a_link_or_after_it_has_gone(self):
        folder, link = self.folder(worker.TEMPORARY[0], "tdlinuxci"), self.root / "link"
        link.symlink_to(self.root)
        with redirect_stdout(StringIO()) as log:
            for _ in range(2):
                worker.remove([str(link / folder.relative_to(self.root))])
        self.assertEqual((folder.exists(), log.getvalue()), (False, ""))

    def test_nobody_looks_at_processes_while_jobs_wait_for_the_lock(self):
        self.warm("other", used=-worker.MAX_AGE)
        locks, looks = [], []

        def outside(original):
            def look():
                lease = lock(worker.ROOT / "workspace.lock", wait=False)
                looks.append((original.__name__, bool(lease)))
                lease and lease.close()
                return original()
            return look

        lock = worker.lock

        def counted(path, **options):
            locks.append(path.name)
            return lock(path, **options)

        self.assertEqual(self.run_fleet()[0], 0)
        self.wait_for_cleanups()
        with patch.multiple(worker, processes=outside(worker.processes), workplaces=outside(worker.workplaces), lock=counted), \
                patch.object(worker, "clean_in_background", lambda: None):
            self.assertEqual(self.run_fleet()[0], 0)
            self.assertEqual(locks.count("workspace.lock"), 1)
            self.assertEqual(looks, [("workplaces", True)])  # A job does not wait for the long look at everything.
            self.clean()
        self.assertGreater(len(looks), 2)
        self.assertEqual(set(looks[1:]), {("processes", True)})

    def test_a_job_that_lost_its_lock_file_keeps_its_workspace(self):
        with worker.workspace("repo", False) as slot:
            (slot / worker.READY).touch()
            (slot / "lock").unlink()
            with worker.workspace("repo", False) as other:
                self.assertNotEqual(other, slot)
            self.clean()
            self.assertTrue(slot.exists())

    def test_a_job_gets_an_empty_folder_while_a_process_still_uses_the_last_one(self):
        code, log = self.run_fleet('echo "tmp=$TMPDIR"')
        self.assertEqual(code, 0, log)
        with patch.object(worker, "clean_in_background", lambda: None):
            self.run_fleet('touch "$TMPDIR/file"')  # Killed before any clean-up.
        left, = worker.TEMPORARY[0].iterdir()
        with self.process_in(left):
            self.assertEqual(self.run_fleet('test -z "$(ls "$TMPDIR")"')[0], 0)
            self.wait_for_cleanups()
            self.assertEqual(list(worker.TEMPORARY[0].iterdir()), [left])
        self.clean()
        self.assertEqual(list(worker.TEMPORARY[0].iterdir()), [])

    # A clean-up never makes a passing job fail.

    def test_no_error_after_the_command_changes_the_result_of_a_job(self):
        def broken(*_, **__):
            raise OSError("broken")

        original = subprocess.run

        def no_pkill(args, **options):
            return broken() if args[0] == "pkill" else original(args, **options)

        for name, guard in {"a folder that vanished": patch.object(os, "utime", broken), "no pkill": patch.object(subprocess, "run", no_pkill),
                            "no process left": patch.object(os, "fork", broken)}.items():
            with self.subTest(name):
                self.assertEqual(self.run_fleet("true")[0], 0)
                with patch.object(worker, "shared", lambda _: worker.SHARED), patch.object(os, "link", os.link):
                    changed = worker.run

                    def run(args, env, **options):  # Everything breaks once the command has ended.
                        result = changed(args, env, **options)
                        if options.get("nonce"):
                            guard.start()
                        return result

                    with patch.object(worker, "run", run):
                        try:
                            code, log = self.run_fleet("true")
                        finally:
                            guard.stop()
                self.assertEqual(code, 0)
                self.assertIn("broken", log)

    def test_a_clean_up_that_fails_stops_no_job_and_the_next_summary_says_it(self):
        with patch.object(worker, "count", side_effect=RuntimeError("cannot count")):
            with patch.object(worker, "MIN_FREE", 2**62), self.assertRaisesRegex(worker.WorkerError, "a job needs"):
                self.run_fleet()
            frees = iter([0])
            with patch.object(worker, "free_space", lambda: next(frees, 2**62)), patch.object(worker, "MIN_FREE", 1):
                code, log = self.run_fleet()
            self.assertEqual(code, 0)
            self.assertIn("cannot count", log)
            with worker.workspace("other", False):
                pass
            self.wait_for_cleanups()
        # Nobody reads the log of the bridge's job, and a job script on ubuntu-main has none. Only the schedule empties the file.
        (self.root / ".cache" / "xyops-fleet").symlink_to(worker.ROOT)
        source = self.script().replace('"xyops-ci"', f'"{getpass.getuser()}"').replace("def clean(closed=None, turn=None):", "def clean(closed=None, turn=None):\n    raise RuntimeError('cannot delete')\n\n\ndef unused():")
        subprocess.run([sys.executable, "-c", source, "clean"], env={**os.environ, "HOME": str(self.root)}, check=True)
        for _ in range(2400):
            if "cannot delete" in (worker.ROOT / "cleanup.log").read_text():
                break
            time.sleep(0.05)
        for request in ("{}", ""):
            self.assertRegex(self.summary(request), r"(?s)\AThe clean-ups after jobs.*cannot count.*cannot delete.*before:")
        self.assertNotIn("cannot", self.summary())

    def test_a_folder_that_cannot_go_is_reported_and_stops_neither_the_rest_nor_the_next_clean_up(self):
        stuck, other = self.folder(worker.TEMPORARY[0], "a", ready=False), self.folder(worker.TEMPORARY[0], "b", ready=False, used=1)
        original = os.unlink

        def unlink(name, **options):
            if name == "stuck":
                raise PermissionError("not this one")
            original(name, **options)

        for name in ("stuck", *map(str, range(20)), *(f"z{n}" for n in range(20))):  # Before and after it, in any order.
            (stuck / name).touch()
        os.utime(stuck, (1, 1))
        with patch.object(os, "unlink", unlink):
            self.assertRegex(self.clean(), f"{stuck} stays for now: PermissionError: not this one")
        self.assertEqual(sorted(path.name for path in stuck.iterdir()), [worker.OWNER, "stuck"])
        self.assertFalse(other.exists())
        self.clean()
        self.assertFalse(stuck.exists())

    def test_what_goes_while_it_is_counted_or_deleted_is_no_error(self):
        slot, cache = self.warm("repo"), self.folder(self.root / "cache" / "repo", "npm")
        left = self.folder(worker.TEMPORARY[0], "left", ready=False)
        (left / "deep").mkdir()
        (left / "deep" / "file").touch()
        size, listed = worker.folder_size, os.scandir

        def count(folder):
            shutil.rmtree(cache, ignore_errors=True)
            return size(folder)

        class Entries(list):
            def __enter__(self):
                return self

            def __exit__(self, *_):
                with patch.object(os, "scandir", listed):
                    shutil.rmtree(left, ignore_errors=True)  # By a process that the job left.

        def scandir(path):
            return Entries(listed(path)) if isinstance(path, int) else listed(path)

        with patch.object(os, "scandir", scandir):
            self.assertEqual(self.clean(SMALL=True, folder_size=count), "")
        self.assertEqual(self.left(slot, cache, left), [True, False, False])

        def delete(folder):
            shutil.rmtree(folder)  # Its job was faster.
            raise FileNotFoundError(folder)

        left = self.folder(worker.TEMPORARY[0], "left", ready=False)
        with patch.object(worker, "delete", delete):
            self.assertEqual(self.clean(), "")

        original, folders = os.unlink, worker.real_folders
        left = self.folder(worker.TEMPORARY[0], "left", ready=False)

        def unlink(name, **options):
            if name == "content":
                original(name, **options)  # Right before the clean-up does.
            original(name, **options)

        with patch.object(os, "unlink", unlink), patch.object(worker, "real_folders", lambda place: [*folders(place), place / "gone"]), \
                redirect_stdout(StringIO()) as log:
            worker.clean_on_request("")
            worker.mark_old_folders("")
        self.assertNotIn("stays for now", log.getvalue())
        self.assertFalse(left.exists())

    def test_a_job_does_not_leave_processes_behind(self):
        with worker.workspace("repo", False) as slot:
            server = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", str(slot)], start_new_session=True)
        self.assertNotEqual(server.wait(timeout=60), 0)

    @skipUnless(sys.platform == "darwin", "only a Mac has a login account")
    def test_the_login_account_of_a_mac_is_refused(self):
        folder = self.folder(worker.TEMPORARY[0], "left", ready=False)
        script = self.script().replace('"xyops-ci"', '"xyops-other"').replace("/usr/local/libexec/xyops-mac-fleet", "/nonexistent")
        result = subprocess.run([sys.executable, "-c", script], env={**os.environ, "HOME": str(self.root), "data_clean": ""},
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(b"this Mac has no xyops-other account", result.stderr)
        self.assertTrue(folder.exists())

    def test_commands_can_compare_with_the_base_branch(self):
        def commit(name):
            (self.src / name).write_text(name)
            git(self.src, "add", name)
            git(self.src, "commit", "-qm", name)

        def same(*args):
            self.assertEqual(git(self.src, *args), git(self.workspaces()[0], *args), args)

        git(self.src, "branch", "-M", "main")
        for name in ("old1", "old2"):
            commit(name)
        git(self.src, "switch", "-qc", "topic/one")
        commit("ahead1")
        git(self.src, "switch", "-q", "main")
        commit("base")
        git(self.src, "update-ref", "refs/remotes/origin/main", "main")
        commit("newer")
        git(self.src, "switch", "-q", "topic/one")
        git(self.src, "merge", "-q", "--no-edit", "refs/remotes/origin/main")
        commit("pushed")
        git(self.src, "remote", "add", "origin", "https://user:token@example.invalid/owner/name.git")
        git(self.src, "config", "remote.https://example.invalid/old/name.git.promisor", "true")
        git(self.src, "update-ref", "refs/remotes/origin/topic/one", "HEAD")
        git(self.src, "branch", "-q", "--set-upstream-to", "origin/topic/one")
        commit("ahead2")
        git(self.src, "update-ref", "refs/remotes/origin/main", "main")  # The base has moved on.
        (self.src / "tracked").write_text("uncommitted\n")
        (self.src / "new").touch()
        commit_as = "git -c user.name=x -c user.email=x@example.invalid commit"  # CI runners have no default name.
        self.assertEqual(self.run_fleet(f"git branch junk; git remote add other x; {commit_as} -qam x")[0], 0)
        for _ in range(2):  # A reused workspace gets the same refs.
            self.assertEqual(self.run_fleet()[0], 0)
            same("status", "--short", "--branch")
            same("log", "--format=%H %P", "origin/main..HEAD")
            same("diff", "origin/main...HEAD")
            same("diff", "--name-only", "HEAD")
            same("merge-base", "HEAD", "origin/main")
            same("rev-parse", "--abbrev-ref", "HEAD", "@{upstream}")
        copy, = self.workspaces()
        self.assertEqual(git(copy, "remote", "-v").split()[1], b"https://example.invalid/owner/name.git")
        self.assertEqual(git(copy, "for-each-ref", "--format=%(refname)").split(),
                         [b"refs/heads/topic/one", b"refs/remotes/origin/main", b"refs/remotes/origin/topic/one"])
        git(copy, "fsck", "--connectivity-only")
        with patch.object(fleet, "MAX_COMMITS", 1), redirect_stderr(StringIO()):
            snapshot = self.snapshot()
        self.assertEqual(list(snapshot.refs), ["refs/remotes/origin/topic/one"])

    def test_partial_clone_does_not_look_up_objects_that_only_the_worker_has(self):
        asked = self.root / "asked"
        git(self.src, "config", "remote.origin.url", f"ext::touch {asked}")
        git(self.src, "config", "remote.origin.promisor", "true")
        git(self.src, "config", "extensions.partialClone", "origin")
        git(self.src, "config", "protocol.ext.allow", "always")
        snapshot = self.snapshot()
        self.assertGreater(len(snapshot.pack(["1" * 40], ["2" * 40])), 100)
        self.assertEqual(len(snapshot.pack([snapshot.head, "1" * 40], ["2" * 40])), 32)
        self.assertFalse(asked.exists())

    def test_tree_mismatch_stops_before_the_command(self):
        original = worker.git

        def tampering(src, env, *args, **kwargs):
            result = original(src, env, *args, **kwargs)
            if args[0] == "clean":
                (src / "tracked").write_text("tampered\n")
            return result

        with patch.object(worker, "git", tampering), self.assertRaisesRegex(worker.WorkerError, "differs.*tracked"):
            self.run_fleet(f"touch {self.root}/ran")
        self.assertFalse((self.root / "ran").exists())

    def test_checkout_that_keeps_changing_is_refused_and_one_change_is_retried(self):
        original = fleet.Snapshot.capture
        changes = []

        def changing(limit):
            def capture(snapshot):
                original(snapshot)
                if len(changes) < limit:
                    changes.append(1)
                    (self.src / "tracked").write_text(f"change {len(changes)}\n")
            return capture

        with patch.object(fleet.Snapshot, "capture", changing(1)):
            snapshot = self.snapshot()
        self.assertEqual(snapshot.git("show", snapshot.tree + ":tracked"), b"change 1\n")
        with patch.object(fleet.Snapshot, "capture", changing(9)), \
                self.assertRaisesRegex(fleet.FleetError, "keeps changing"):
            self.snapshot()

    def test_command_starts_as_in_a_terminal(self):
        (self.src / "no-shebang").write_text('printf "%s|" "$@"\n')
        (self.src / "no-shebang").chmod(0o755)
        self.assertEqual(self.run_fleet(argv=["./no-shebang", "a b", "$HOME"])[0], 0)
        self.assertEqual(self.run_fleet(argv=["missing-command"])[0], 127)
        self.assertEqual(self.run_fleet(argv=["./tracked"])[0], 126)
        self.assertEqual(self.run_fleet("kill -TERM $$")[0], 143)

    def test_setup_runs_only_when_its_inputs_change(self):
        def installs():
            return len(self.installs.read_text().splitlines())

        (self.src / "pnpm-lock.yaml").write_text("one\n")
        code, log = self.run_fleet("exit 3")
        self.assertEqual((code, installs()), (3, 1))
        self.assertNotIn("--clean", log)
        (self.src / "tracked").write_text("source change\n")
        code, log = self.run_fleet("exit 3")
        self.assertEqual((code, installs()), (3, 1))
        self.assertIn("--clean", log)
        (self.src / "pnpm-lock.yaml").write_text("two\n")
        self.run_fleet(setup="skip")
        self.assertEqual(installs(), 1)
        self.assertEqual(self.run_fleet("grep two node_modules/lock")[0], 0)
        self.assertEqual(installs(), 2)
        self.run_fleet(setup="force")
        self.assertEqual(installs(), 3)
        self.run_fleet("test -e node_modules/lock", clean=True)
        self.assertEqual((installs(), len(self.workspaces())), (4, 1))
        (self.src / ".fleet-setup").write_text("touch node_modules/custom\n")
        self.assertEqual(self.run_fleet("test -e node_modules/custom")[0], 0)
        self.assertEqual(installs(), 4)

    def run_prepared(self, script="true", setup="auto", **kwargs):
        """Run a command as the client sends it, with the environment completed first."""
        return self.run_fleet(argv=fleet.prepared(["sh", "-c", script], setup), setup=setup, **kwargs)

    def test_a_prepared_command_keeps_its_arguments_and_exit_code(self):
        code, log = self.run_fleet(argv=fleet.prepared(["sh", "-c", 'printf "%s|" "$@"; echo; exit 7', "x", "a b", "$HOME"], "auto"))
        self.assertEqual(code, 7, log)
        self.assertIn("a b|$HOME|", log)
        self.assertEqual(self.run_fleet(argv=fleet.prepared(["missing-command"], "auto"))[0], 127)

    def test_preparing_fetches_what_packages_leave_to_their_user(self):
        scripts = {"playwright-core@1.0.0": "cli.js", "playwright-core@2.0.0": "cli.js", "electron@9": "install.js"}
        install = " && ".join(
            f"mkdir -p {folder} && touch {folder}/{script}" for package, script in scripts.items()
            for folder in [f"node_modules/.pnpm/{package}/node_modules/{package.partition('@')[0]}"])
        tools = self.root / "bin"
        tools.mkdir()
        (tools / "node").write_text('#!/bin/sh\necho "${1##*/} $2 $3 $4 $PLAYWRIGHT_BROWSERS_PATH" >> "$NODE_LOG"\n'
                                    'test ! -e "$NODE_LOG.fail"\n')
        (tools / "node").chmod(0o755)
        calls = self.root / "node.log"
        (self.src / ".fleet-setup").write_text(install + "\n")

        def toolchain(_src, _cwd, env, *_):
            env["PATH"] = f"{tools}:{env['PATH']}"
            env["NODE_LOG"] = str(calls)

        with patch.object(worker, "toolchain", toolchain):
            self.assertEqual(self.run_prepared(setup="skip")[0], 0)
            self.assertFalse(calls.exists())
            failed = Path(f"{calls}.fail")
            failed.touch()
            code, log = self.run_prepared()
            self.assertEqual(code, 0, log)  # The command may not need what is missing.
            self.assertIn("could not fetch browsers", log)
            failed.unlink()
            calls.unlink()
            for _command in range(2):
                code, log = self.run_prepared()
                self.assertEqual(code, 0, log)
            downloads, = worker.SHARED.glob("downloads-*")
            browsers = downloads / "browsers"
            fetches = [f"cli.js install --only-shell chromium {browsers}"] * 2 + [f"install.js    {browsers}"]
            self.assertEqual(sorted(calls.read_text().splitlines()), fetches)
            calls.unlink()
            self.run_prepared(setup="force")  # Installs the same packages again, which can remove what was fetched.
            self.assertEqual(sorted(calls.read_text().splitlines()), fetches)

    def test_temporary_files_stay_out_of_dot_folders_and_are_removed(self):
        code, log = self.run_prepared('ls "$TMPDIR" | wc -l; touch "$TMPDIR/file"; echo "tmp=$TMPDIR"; '
                                      'stat -c %a "$TMPDIR" 2>/dev/null || stat -f %Lp "$TMPDIR"; exit 3')
        self.assertEqual(code, 3, log)
        folder = Path(re.search("tmp=(.*)", log)[1])
        self.assertEqual(folder.parent, worker.TEMPORARY[0])
        self.assertRegex(log, r"(?m)^\s*0$")
        self.assertRegex(log, r"(?m)^700$")
        self.wait_for_cleanups()
        self.assertFalse(folder.exists())

    def test_a_checkout_cannot_replace_the_modules_that_prepare_it(self):
        (self.src / "gzip.py").write_text("raise SystemExit(9)\n")
        code, log = self.run_prepared()
        self.assertEqual(code, 0, log)

    def test_files_have_normal_modes(self):
        (self.src / "tool").write_text("#!/bin/sh\n")
        (self.src / "tool").chmod(0o755)
        (self.src / "link").symlink_to("nowhere")
        code, log = self.run_prepared("touch new && ls -l tracked new tool | cut -c1-10")
        self.assertEqual(code, 0, log)
        self.assertEqual((log.count("-rw-r--r--"), log.count("-rwxr-xr-x")), (2, 1), log)
        copy, = self.workspaces()
        before = (copy / "tracked").stat()
        code, log = self.run_prepared("git diff-files --quiet")  # Fails if Git's index has other file times.
        self.assertEqual(code, 0, log)
        after = (copy / "tracked").stat()
        self.assertEqual((after.st_ino, after.st_mtime_ns), (before.st_ino, before.st_mtime_ns))

    def test_commands_get_the_rust_of_the_machine(self):
        account = self.root / "account"
        cargo = account / ".cargo" / "bin" / "cargo"
        cargo.parent.mkdir(parents=True)
        cargo.write_text('#!/bin/sh\necho "$RUSTUP_HOME $CARGO_HOME"\n')
        cargo.chmod(0o755)
        with patch.multiple(worker, **{name: account / path for name, path in PLACES.items()}):
            code, log = self.run_fleet(argv=fleet.prepared(["cargo"], "auto"))
            self.wait_for_cleanups()
            downloads, = worker.SHARED.glob("downloads-*")
        self.assertEqual(code, 0, log)
        self.assertIn(f"{account}/.rustup {downloads}/cargo\n", log)

    def test_job_account_runs_the_script_and_stops_when_its_launcher_dies(self):
        # Stands in for sudo and the root-owned wrapper, which read one JSON line and run its script.
        sudo = self.root / "bin" / "sudo"
        sudo.parent.mkdir()
        sudo.write_text(f"""#!{sys.executable}
import json, os, sys
job = json.loads(sys.stdin.buffer.readline())
os.environ.update(job["env"], INNER="1")
exec(compile(job["script"], "fleet-worker", "exec"), {{"__name__": "__main__"}})
""")
        sudo.chmod(0o755)
        script = self.root / "job.py"
        source = self.script().replace('"/usr/local/libexec/xyops-mac-fleet"', repr(str(sudo)))
        script.write_text(source.replace("def execute():", f"""def execute():
    if os.environ["data_fleet"] == "quick":
        return 7
    try:
        print(os.environ["data_fleet"], os.getpid(), flush=True)
        time.sleep(30)
    finally:
        Path({str(self.root / "stopped")!r}).touch()


def unused():""").replace("getpass.getuser() == JOB_ACCOUNT", "'INNER' in os.environ"))
        env = {**os.environ, "HOME": str(self.root), "PATH": f"{sudo.parent}:{os.environ['PATH']}", "data_fleet": "payload", "JOB_BASE_URL": "x"}
        quick = subprocess.run([sys.executable, str(script)], env={**env, "data_fleet": "quick"},
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.assertEqual((quick.returncode, quick.stderr), (7, b""))
        backups = self.root / ".t3" / "operational-backups"  # Of the login account.
        for at in range(1, 4):
            (backups / str(at)).mkdir(parents=True)
            os.utime(backups / str(at), (at, at))
        cleaned = subprocess.run([sys.executable, str(script)], env={**env, "data_clean": ""}, stdout=subprocess.PIPE)
        self.assertEqual((cleaned.returncode, sorted(path.name for path in backups.iterdir())), (0, ["1", "2", "3"]))
        self.assertIn(b"after: 0 workspaces, in use: none; 0 folders to delete; without the fleet's mark: none;", cleaned.stdout)
        self.assertTrue((self.root / ".cache" / "xyops-fleet" / "checkouts").is_dir())
        launcher = subprocess.Popen([sys.executable, str(script)], env=env, stdout=subprocess.PIPE)
        self.addCleanup(launcher.stdout.close)
        self.assertEqual(launcher.stdout.readline().split()[0], b"payload")
        launcher.kill()
        launcher.wait()
        self.assertEqual(launcher.stdout.read(), b"")  # The job has closed its output, so it has ended.
        self.assertTrue((self.root / "stopped").exists())

    def test_failed_or_interrupted_setup_runs_again(self):
        (self.src / "pnpm-lock.yaml").write_text("one\n")
        (self.src / "fail").touch()
        with self.assertRaisesRegex(worker.WorkerError, "install locally first"):
            self.run_fleet(f"touch {self.root}/ran")
        (self.src / "fail").unlink()
        original = worker.run

        def interrupted(args, env, **kwargs):
            if args[0] == "sh":
                raise worker.Stopped
            return original(args, env, **kwargs)

        with patch.object(worker, "run", interrupted), self.assertRaises(worker.Stopped):
            self.run_fleet()
        self.assertFalse((self.root / "ran").exists())
        self.assertEqual(self.run_fleet("test -e node_modules/lock")[0], 0)

    def test_setup_must_not_edit_the_checkout(self):
        (self.src / ".fleet-setup").write_text("echo changed >> tracked\n")
        with self.assertRaisesRegex(worker.WorkerError, "setup changed files.*tracked"):
            self.run_fleet(f"touch {self.root}/ran")
        self.assertFalse((self.root / "ran").exists())

    def test_clones_share_workspaces(self):
        names = set()
        for url in ("https://github.com/Owner/Name.git", "git@github.com:owner/name", "https://github.com/other/name"):
            git(self.src, "remote", "add", "origin", url)
            names.add(fleet.repository(self.src))
            git(self.src, "remote", "remove", "origin")
        self.assertEqual(len(names), 2)

    def test_refuses_suspicious_new_names_and_key_material(self):
        (self.src / "credentials.json").write_text("{}")
        (self.src / "ordinary.txt").write_text("-----BEGIN OPENSSH PRIVATE KEY-----")
        (self.src / "staged.txt").write_text("-----BEGIN OPENSSH PRIVATE KEY-----")
        git(self.src, "add", "staged.txt")
        (self.src / "staged.txt").write_text("innocuous working copy")
        with self.assertRaisesRegex(fleet.FleetError, "credentials.json.*ordinary.txt.*staged.txt"):
            self.snapshot()
        with redirect_stderr(StringIO()) as warning:
            self.snapshot(allow_secrets=True)
        self.assertIn("ordinary.txt", warning.getvalue())

    def test_macbook_requires_the_isolated_worker(self):
        with patch.object(worker.platform, "node") as node, \
                patch.object(worker.subprocess, "check_output") as interfaces, \
                patch.object(worker.pwd, "getpwuid") as account, \
                patch.object(worker.os.path, "isfile", return_value=True) as installed:
            account.return_value.pw_name = worker.JOB_ACCOUNT
            interfaces.return_value = f"utun11:\n\tinet {fleet.MACBOOK_IP} --> {fleet.MACBOOK_IP} netmask 0xffffffff\n"
            self.assertEqual(worker.worker_host("darwin"), fleet.MACBOOK_IP)
            node.assert_not_called()
            installed.return_value = False
            with self.assertRaises(worker.WorkerError):
                worker.worker_host("darwin")
            installed.return_value = True
            account.return_value.pw_name = "Apple"
            with self.assertRaises(worker.WorkerError):
                worker.worker_host("darwin")
            node.return_value = "other-mac.local"
            with self.assertRaises(worker.WorkerError):
                worker.worker_host("darwin")
            interfaces.return_value = f"\tinet 100.92.175.12 --> {fleet.MACBOOK_IP} netmask 0xffffffff\n"
            with self.assertRaises(worker.WorkerError):
                worker.worker_host("darwin")
            account.return_value.pw_name = worker.JOB_ACCOUNT
            node.return_value = "macbook-pro"
            with self.assertRaises(worker.WorkerError):
                worker.worker_host("darwin")

    def test_targets_put_the_ci_mac_last_and_leave_out_other_machines(self):
        workers = {
            "linux-id": {"hostname": "ubuntu-main", "groups": ["linux"]},
            fleet.MACBOOK: {"hostname": "macbook-pro", "title": "MacBook Pro", "groups": ["mac"]},
            "windows-id": {"title": "MINI", "groups": ["windows"]},
            fleet.MINI_LINUX: {"title": "mini-linux", "groups": ["main"]},
        }
        self.assertEqual(fleet.targets("any", workers), ["linux", fleet.MACBOOK])
        for free, expected in ((fleet.MAC_MIN_FREE, ["linux", fleet.MACBOOK]), (fleet.MAC_MIN_FREE - 1, ["linux"])):
            full = {**workers, fleet.MACBOOK: {**workers[fleet.MACBOOK], "info": {"monitors": {"mac_data_free": free}}}}
            self.assertEqual(fleet.targets("any", full), expected)
            self.assertEqual(fleet.targets("mac", full), [fleet.MACBOOK])  # It cleans up, or says what is missing.
        swapping = {**workers, fleet.MACBOOK: {"info": {"monitors": {"mac_swap_used": 60 * 2**30}}}}
        self.assertEqual(fleet.targets("any", swapping), ["linux"])
        for selector in ("mac", fleet.MACBOOK_IP):
            with self.assertRaisesRegex(fleet.FleetError, "60.0 GiB of swap.*above 16.*xyops-restart-fseventsd"):
                fleet.targets(selector, swapping)
        self.assertEqual(fleet.targets("linux", workers), ["linux"])
        self.assertEqual(fleet.targets("mini-linux", workers), [fleet.MINI_LINUX])
        self.assertEqual(fleet.targets("mac", workers), [fleet.MACBOOK])
        self.assertEqual(fleet.targets("UBUNTU-MAIN", workers), ["linux-id"])
        self.assertEqual(fleet.targets("100.92.175.123", workers), [fleet.MACBOOK])
        for selector in ("windows", "MINI", "unknown", "macbook-pro"):
            with self.assertRaises(fleet.FleetError):
                fleet.targets(selector, workers)

    def test_portable_commands_do_not_wait_for_a_specific_worker(self):
        policies = [fleet.job_limit(t) for t in [*fleet.TARGETS.values(), [fleet.MINI_LINUX]]]
        self.assertEqual(len({p["cap_key"] for p in policies}), len(policies))
        self.assertEqual(fleet.job_limit(list(reversed(fleet.TARGETS["any"]))), policies[0])
        for policy in policies:
            self.assertRegex(policy["cap_key"], r"^[a-z0-9_]{1,32}$")
            self.assertEqual(policy["amount"], fleet.UNBOUNDED)
            self.assertGreater(policy["amount"], 0)  # Zero strands queued work in xyOps.
            self.assertNotIn("weight", policy)

    def test_stream_interrupt_aborts_only_its_job(self):
        api = Mock()
        api.upload.side_effect = lambda name: f"/files/user/key/{name}"
        api.call.return_value = {"id": "job1"}
        api.events.side_effect = KeyboardInterrupt
        with redirect_stderr(StringIO()):
            result = fleet.remote_run(api, ["linux"], {}, self.snapshot(), ["echo", "$(pwd)"], OPTIONS)
        self.assertEqual(result, 130)
        start = api.call.call_args_list[0].args
        self.assertEqual(start[0], "run_event")
        self.assertEqual(start[1]["targets"], ["linux"])
        self.assertIn(fleet.job_limit(["linux"]), start[1]["limits"])
        self.assertIn({"type": "time", "enabled": True, "abort": True, "duration": OPTIONS.timeout * 60},
                      start[1]["limits"])
        manifest = json.loads(base64.b64decode(start[1]["input"]["data"]["fleet"]))
        self.assertEqual(manifest["argv"][-2:], ["echo", "$(pwd)"])
        self.assertEqual(manifest["argv"][:3], ["python3", "-I", "-c"])
        api.call.assert_called_with("abort_job", {"id": "job1"})


def run():
    """Run the tests in a folder of their own. Then stop what they left running, and fail if they did."""
    global RUN
    if not RUN:
        RUN = mkdtemp(prefix="fleet-test-")
        os.execve(sys.executable, [sys.executable, *sys.argv], {**os.environ, "FLEET_TEST_RUN": RUN})
    tempfile.tempdir = RUN
    passed = main(exit=False).result.wasSuccessful()
    left = processes_of_this_run()
    for pid in left:
        with suppress(ProcessLookupError):
            os.kill(pid, signal.SIGKILL)
    shutil.rmtree(RUN, ignore_errors=True)
    if left:
        print("The tests left processes behind:", *left.values(), sep="\n  ", file=sys.stderr)
    return 0 if passed and not left else 1


if __name__ == "__main__":
    sys.exit(run())
