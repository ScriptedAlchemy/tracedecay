#!/usr/bin/env python3
"""Fleet tests: the real client and worker code, local Git repositories and a fake xyOps conductor."""

from argparse import Namespace
from contextlib import contextmanager, redirect_stderr, redirect_stdout, suppress
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest import TestCase, main, skipUnless
from unittest.mock import Mock, patch
import base64
import errno
import importlib.machinery
import importlib.util
import json
import os
import re
import resource
import signal
import subprocess
import sys
import time


def load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, str(Path(__file__).with_name(file)))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


sys.dont_write_bytecode = True
fleet = load("fleet", "fleet")
worker = load("fleet_worker", "fleet-worker.py")
OPTIONS = Namespace(timeout=60, setup="auto", clean=False)
# Each test sets its own folder. A thread that outlives its test must not find the real one of this account.
worker.ROOT = Path("/nonexistent/.cache/fleet")
worker.WORKSPACES = worker.ROOT / "workspaces"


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
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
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
        for name, value in {
            "ROOT": self.root / ".cache" / "fleet", "WORKSPACES": self.root / ".cache" / "fleet" / "workspaces",
            "WARM_WORKSPACES": 1, "BUDGET": float("inf"), "MIN_FREE": 0, "TRIM_BELOW": 0, "ADMIT": str(self.admit),
            "toolchain": lambda *_: None,
            "JS_SETUPS": {"pnpm-lock.yaml": f"echo run >> {self.installs}; test ! -e fail && "
                                            "mkdir -p node_modules && cp pnpm-lock.yaml node_modules/lock"},
        }.items():
            patcher = patch.object(worker, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self.wait_for_cleanups)
        self.sent = []

    def wait_for_cleanups(self):
        """Wait for the clean-ups that finished jobs left running in the background."""
        with suppress(ChildProcessError):
            while True:
                os.wait()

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

        log = self.root / "log"
        job = TemporaryDirectory(dir=self.root)
        self.addCleanup(job.cleanup)
        with log.open("w") as output, chdir(job.name), patch.object(sys, "stdout", output), \
                patch.object(worker, "receive_pack", receive), \
                patch.object(worker, "load_manifest", lambda: (manifest, "linux", "x64", "ubuntu-main")):
            code = worker.execute()
        return code, re.sub(r"fleet-output 0{32} (\S+)\n", lambda line: base64.b64decode(line[1]).decode(errors="replace"), log.read_text())

    def workspaces(self):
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
        slot, = worker.by_age()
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
        retiring = Thread(target=worker.clean)

        def end():  # The other job ends, and a clean-up wants its workspace.
            lease.close()
            os.utime(slot, (1, 1))
            retiring.start()
            time.sleep(0.5)
            self.assertTrue(slot.exists())

        with self.after_the_first_link(end):
            self.run_whole()
        retiring.join()
        self.wait_for_cleanups()  # That of the new job forked from this process, perhaps while the thread held a lock.
        self.assertFalse(slot.exists())
        self.assertLess(self.sent[-1], 1000)  # All packs came from the other workspace.

    def test_a_workspace_that_got_only_some_packs_starts_over(self):
        slot, _ = self.busy_workspace()
        # A job with --clean empties its own workspace, and needs no lock for that.
        with self.after_the_first_link(lambda: worker.delete(slot / "src")):
            self.run_whole()
        self.assertGreater(self.sent[-1], self.sent[0])  # Every commit was sent, and not only the last one.
        self.run_whole()

    def test_a_workspace_is_warm_only_once_its_packs_are_known_to_be_whole(self):
        slot, _ = self.busy_workspace()
        pack = max((slot / "src" / ".git" / "objects" / "pack").glob("*.pack"), key=lambda path: path.stat().st_size)
        for file in pack.parent.glob(pack.stem + ".*"):
            file.unlink()
        original, seen = worker.whole, []

        def whole(listed, src, env):
            seen.append(worker.warm(src.parent))
            return original(listed, src, env)

        with patch.object(worker, "whole", whole):
            self.run_whole()
        self.assertEqual(seen, [False])
        self.assertGreater(self.sent[-1], self.sent[0])
        self.run_whole()

    def test_a_job_that_is_killed_while_it_empties_its_workspace_leaves_nothing_warm(self):
        self.assertEqual(self.run_fleet()[0], 0)
        slot, = worker.by_age()
        with patch.object(worker, "delete", side_effect=worker.Stopped), self.assertRaises(worker.Stopped):
            with worker.workspace(self.snapshot().repo, True):
                pass
        self.assertTrue((slot / "src" / ".git").is_dir())
        self.assertFalse(worker.warm(slot))

    def test_a_workspace_in_which_git_failed_is_not_used_again(self):
        (self.src / "large").write_bytes(os.urandom(100_000))
        self.assertEqual(self.run_fleet("mkdir node_modules; touch node_modules/warm")[0], 0)
        copy, = self.workspaces()
        for pack in (copy / ".git" / "objects" / "pack").glob("*.pack"):
            pack.chmod(0o600)
            pack.write_bytes(b"")
        (self.src / "tracked").write_text("changed\n")
        with self.assertRaisesRegex(worker.WorkerError, "git failed.*next job does not use"):
            self.run_fleet()
        code, log = self.run_fleet("ls node_modules; git fsck --connectivity-only && wc -c large")
        self.assertEqual(code, 0, log)
        self.assertNotIn("warm", log)
        self.assertEqual(len(self.workspaces()), 1)

    def test_a_job_that_ended_before_its_checkout_was_complete_leaves_nothing_warm(self):
        original = worker.checkout

        def stopped(*args):
            raise worker.Stopped

        with patch.object(worker, "checkout", stopped), self.assertRaises(worker.Stopped):
            self.run_fleet()
        slot = self.workspaces()[0].parent
        (slot / "src" / "left").touch()
        with patch.object(worker, "checkout", original):
            self.assertEqual(self.run_fleet("test ! -e left")[0], 0)
        self.assertEqual(self.workspaces(), [slot / "src"])

    def warm(self, repo, *, megabytes=0, used=0, branches=None):
        """Leave an idle workspace that a job last used `used` seconds after the others."""
        worker.make_folders()
        slot = Path(worker.tempfile.mkdtemp(prefix=f"{repo}-", dir=worker.WORKSPACES))
        (slot / "lock").touch()
        (slot / "content").write_bytes(os.urandom(megabytes * 2**20))
        at = time.time() - 1000 + used
        if branches:
            (slot / "branches").write_text("".join(f"{name}\n" for name in branches))
            os.utime(slot / "branches", (at, at))
        os.utime(slot, (at, at))
        return slot

    @contextmanager
    def disk(self, megabytes, **limits):
        """A disk that only the fleet uses, and limits in MiB."""
        def free():
            return megabytes * 2**20 - sum(f.lstat().st_size for f in worker.ROOT.rglob("content"))

        with patch.multiple(worker, free_space=free, **{name: size * 2**20 for name, size in limits.items()}):
            yield

    def left(self, *slots):
        """Say which of these remain, and check that nothing waits in `retired`."""
        self.assertEqual(list((worker.ROOT / "retired").iterdir()), [])
        return [slot.exists() for slot in slots]

    def test_a_busy_cache_never_rejects_a_job_and_shrinks_as_jobs_end(self):
        with worker.workspace("repo", False) as first:
            (first / "active").touch()
            with worker.workspace("repo", False) as second:
                self.assertNotEqual(first, second)
            self.wait_for_cleanups()
            self.assertEqual(self.left(first, second), [True, False])
            self.assertTrue((first / "active").exists())
        self.wait_for_cleanups()
        with worker.workspace("repo", False) as reused:
            self.assertEqual(reused, first)

    def test_a_finished_job_leaves_one_warm_workspace_whether_it_passed_or_failed(self):
        older = self.warm(self.snapshot().repo)
        with worker.lock(older / "lock"):  # Both jobs need a workspace of their own.
            self.assertEqual(self.run_fleet("exit 3")[0], 3)
            self.wait_for_cleanups()
            self.assertEqual([path.parent for path in self.workspaces()], [older])
        other = self.warm("other")
        self.assertEqual(self.run_fleet()[0], 0)
        self.wait_for_cleanups()
        self.assertEqual(self.left(older, other), [True, True])

    def test_warm_workspaces_beyond_the_limit_go_oldest_first(self):
        slots = [self.warm("repo", used=n) for n in (2, 1, 3)]
        other, expired = self.warm("other"), self.warm("expired", used=-worker.MAX_AGE)
        with patch.object(worker, "WARM_WORKSPACES", 2):
            worker.clean()
        self.assertEqual(self.left(*slots, other, expired), [True, False, True, True, False])

    def test_over_budget_the_least_recently_used_goes_first_and_one_in_use_stays(self):
        in_use, old, recent = (self.warm(name, megabytes=2, used=n) for n, name in enumerate("abc"))
        with self.disk(100, BUDGET=5), worker.lock(in_use / "lock"):
            self.assertLess(worker.clean(), 5 * 2**20)
        self.assertEqual(self.left(in_use, old, recent), [True, False, True])
        with self.disk(100, BUDGET=1), worker.lock(in_use / "lock"):
            worker.clean()
            self.assertEqual(self.left(in_use, recent), [True, False])
        with self.disk(100, BUDGET=1):
            worker.clean()
        self.assertEqual(self.left(in_use), [False])

    def test_what_workspaces_share_counts_once(self):
        def clone(source, target):
            subprocess.run(["cp", "-c", source, target], check=True)

        worker.make_folders()
        for copy in (os.link, clone) if sys.platform == "darwin" else (os.link,):
            store = worker.package_store()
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
                for package in store.iterdir():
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
        old, recent, in_use = self.warm("a", megabytes=2), self.warm("b", megabytes=2, used=1), self.warm("c")
        store, downloads = worker.package_store(), worker.ROOT / "downloads"
        for folder in (store, downloads):
            (folder / "content").write_bytes(os.urandom(2 * 2**20))
        with worker.lock(in_use / "lock"):  # All that a job of any version of the worker holds.
            with self.disk(10, TRIM_BELOW=4):
                worker.clean()
                self.assertEqual(self.left(old, recent, store, downloads), [False, True, True, True])
            with self.disk(10, MIN_FREE=9, TRIM_BELOW=9, BUDGET=1):
                worker.clean()
                self.assertEqual(self.left(recent, in_use, store, downloads), [False, True, True, True])
        os.utime(store, (1, 1))
        with self.disk(10, MIN_FREE=7, TRIM_BELOW=9):
            worker.clean()
        self.assertEqual(self.left(store, downloads), [False, True])
        with self.disk(10, MIN_FREE=9, TRIM_BELOW=9):
            worker.clean()
        self.assertEqual(self.left(downloads), [False])

    def test_caches_of_pull_request_jobs_share_the_budget_and_stay_while_one_runs(self):
        names = ("npm", "playwright", "ios-evidence/j1", "ios-evidence/j2")
        caches = [self.root / "cache" / "repo" / name for name in names]
        job = self.root / "jobs" / "j1.aB123456"
        job.mkdir(parents=True)
        for at, (cache, megabytes) in enumerate(zip(caches, (2, 5, 2, 2))):
            cache.mkdir(parents=True)
            (cache / "content").write_bytes(os.urandom(megabytes * 2**20))
            os.utime(cache, (at + 1, at + 1))
        with patch.object(worker, "SMALL", True), self.disk(100, CACHE_CAP=4, BUDGET=5):
            worker.clean()
            self.assertEqual(self.left(*caches), [True] * 4)
            job.rmdir()
            worker.clean()
            # One is over its own cap. Then the least recently used goes until the rest fits.
            self.assertEqual(self.left(*caches), [False, False, True, True])

    def caches(self, **sizes):
        """Make caches of pull request jobs, each used a second after the one before."""
        made = []
        for at, (name, megabytes) in enumerate(sizes.items()):
            made.append(self.root / "cache" / "repo" / name.replace("_", "-"))
            made[-1].mkdir(parents=True)
            (made[-1] / "content").write_bytes(os.urandom(megabytes * 2**20))
            os.utime(made[-1], (at + 1, at + 1))
        return made

    def test_a_cache_goes_at_its_own_limit_and_bazels_is_higher(self):
        caches = self.caches(npm=3, pnpm=5, bazel_disk=7)
        with patch.object(worker, "SMALL", True), self.disk(100, CACHE_CAP=4, BAZEL_CAP=8):
            worker.clean()
            self.assertEqual(self.left(*caches), [True, False, True])
            (caches[2] / "more").write_bytes(os.urandom(2 * 2**20))
            (worker.ROOT / "sizes.json").unlink()  # An hour later
            worker.clean()
        self.assertEqual(self.left(*caches), [True, False, False])

    def test_the_caches_of_linux_jobs_are_not_the_clean_ups_business(self):
        caches = self.caches(npm=5)
        slot = self.warm("repo")
        with patch.object(worker, "SMALL", False), self.disk(100, BUDGET=4):
            worker.clean()
            self.assertEqual(self.left(slot), [True])  # They do not count toward its budget either.
        with patch.object(worker, "SMALL", False), self.disk(1, CACHE_CAP=1, BUDGET=1, MIN_FREE=9, TRIM_BELOW=9):
            worker.clean()
            self.assertEqual(self.left(*caches), [True])
        with patch.object(worker, "SMALL", True), self.disk(1, CACHE_CAP=1, BUDGET=1, MIN_FREE=9, TRIM_BELOW=9):
            worker.clean()
        self.assertEqual(self.left(*caches), [False])

    def test_the_temporary_folder_of_a_running_job_stays(self):
        with worker.workspace("repo", False) as slot, worker.temporary_folder(slot) as folder:
            os.utime(folder, (1, 1))
            with patch.object(worker, "open_files", set):  # Between two commands nothing may be open there.
                worker.clean()
            self.assertTrue(folder.exists())

    def test_a_branch_that_closed_in_another_repository_changes_nothing(self):
        ours, theirs = (self.warm(name * 64, branches=["topic"]) for name in "ab")
        with redirect_stdout(StringIO()):
            worker.clean_on_request(json.dumps({"b" * 64: {"topic": time.time()}}))
        self.assertEqual(self.left(ours, theirs), [True, False])

    def test_counting_hides_no_warm_workspace_from_a_job(self):
        slot = self.warm("repo")
        original, used = worker.busy, []

        def start():
            with worker.workspace("repo", False) as found:
                used.append(found)

        jobs = []

        def busy(folder):  # A job starts while the clean-up holds this lock to test it.
            lease = worker.lock(folder / "lock", wait=False)
            jobs.append(Thread(target=start))
            jobs[-1].start()
            time.sleep(0.5)
            lease.close()
            return original(folder)

        with patch.object(worker, "busy", busy):
            worker.measure()
        for job in jobs:
            job.join()
        self.assertEqual(used, [slot])

    def test_a_folder_that_goes_while_it_is_counted_does_not_stop_a_clean_up(self):
        old, new = self.warm("repo"), self.warm("repo", used=1)
        caches = self.caches(first=1, second=1)
        original = worker.folder_size

        def count(folder):  # xyops-ios.sh deletes old evidence without a lock of the fleet.
            worker.subprocess.run(["rm", "-rf", caches[1]], check=True)
            return original(folder)

        with patch.multiple(worker, SMALL=True, folder_size=count):
            worker.clean()
        self.assertEqual(self.left(old, new, *caches), [False, True, True, False])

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
        self.warm("repo")
        older = self.warm("repo", used=-1)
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
                with worker.workspace("other", False) as slot:
                    print(slot, flush=True)
            finally:
                os._exit(0)
        os.close(writer)
        with open(reader) as output:
            slot = Path(output.readline().strip())
            closed = Thread(target=output.read, daemon=True)
            closed.start()
            closed.join(20)
            self.assertFalse(closed.is_alive(), "xyOps waits for the job's output to close")
        os.waitpid(job, 0)
        with suppress(ProcessLookupError):
            os.killpg(job, signal.SIGKILL)  # What is left of the session goes too.
        lease = worker.lock(slot / "lock", wait=False)
        self.assertTrue(lease)
        lease.close()
        self.assertTrue(older.exists())
        blocked.close()
        for _ in range(400):
            if not older.exists():
                break
            time.sleep(0.05)
        self.assertFalse(older.exists())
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
        self.assertEqual(list(worker.ROOT.glob("*.new")), [])

    def test_a_folder_that_the_disk_has_no_space_to_move_shrinks_until_it_can(self):
        outside = self.outside("login")
        old, new = self.warm("repo"), self.warm("repo", used=1)
        (old / "link").symlink_to(outside)
        (old / "file").symlink_to(outside / "keep" / "file")
        (worker.ROOT / "tmp" / "link0000").symlink_to(outside)
        os.utime(old, (time.time() - 2000,) * 2)
        original = Path.rename

        def full(path, target):
            if path.is_symlink() or (path / "content").exists():
                raise OSError(errno.ENOSPC, "No space left on device")
            return original(path, target)

        with patch.object(Path, "rename", full):
            worker.clean()
        self.assertEqual(self.left(old, new), [False, True])
        self.assert_intact(outside)

    @skipUnless(sys.platform == "darwin", "needs hdiutil")
    def test_a_job_starts_on_a_disk_without_a_free_byte(self):
        image, disk = self.root / "disk.dmg", self.root / "disk"
        disk.mkdir()
        subprocess.run(["hdiutil", "create", "-size", "64m", "-fs", "APFS", "-volname", "fleet-test", "-quiet", image], check=True)
        subprocess.run(["hdiutil", "attach", "-nobrowse", "-quiet", "-mountpoint", disk, image], check=True)
        self.addCleanup(subprocess.run, ["hdiutil", "detach", "-force", "-quiet", disk])
        self.addCleanup(self.wait_for_cleanups)
        root = disk / ".cache" / "fleet"
        with patch.multiple(worker, ROOT=root, WORKSPACES=root / "workspaces"):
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

    def test_workspaces_of_a_closed_pull_request_go_even_if_one_was_in_use(self):
        gone, shared, open_, later = (self.warm(f"{n}" * 64, branches=names) for n, names in enumerate(
            (["closed"], ["closed", "main"], ["open"], ["closed"])))
        repositories = [slot.name[:-9] for slot in (gone, shared, open_, later)]
        in_use = self.warm("f" * 64, branches=["closed"])
        os.utime(later / "branches")  # A job began after the pull request closed.
        closed = {repo: {"closed": time.time() - 500} for repo in [*repositories, "f" * 64]}
        with redirect_stdout(StringIO()) as log:
            with worker.lock(in_use / "lock"):
                worker.clean_on_request(json.dumps(closed))
            self.assertEqual(self.left(gone, shared, open_, later, in_use), [False, True, True, True, True])
            worker.clean_on_request("")  # The schedule brings no list.
        self.assertEqual(self.left(in_use), [False])
        self.assertRegex(log.getvalue(), r"before: 5 workspaces.*\n.*after: 4 workspaces, 0 retired, .* GiB free")

    def test_a_job_records_its_branch(self):
        git(self.src, "branch", "-M", "topic/one")
        self.run_fleet()
        branches = self.workspaces()[0].parent / "branches"
        self.assertEqual(branches.read_text(), "topic/one\n")
        git(self.src, "branch", "-M", "other")
        self.run_fleet()
        self.assertEqual(branches.read_text(), "other\ntopic/one\n")
        self.run_fleet(clean=True)
        self.assertEqual(branches.read_text(), "other\n")

    def test_the_next_run_finishes_a_clean_up_that_was_killed(self):
        slots = [self.warm("repo", used=n) for n in range(4)]
        (slots[0] / "read-only").mkdir()
        (slots[0] / "read-only" / "file").touch()
        (slots[0] / "read-only").chmod(0o500)
        left = worker.ROOT / "tmp" / "left0000"
        left.mkdir()
        child = os.fork()
        if not child:
            try:
                def stall(folder):
                    (folder / "content").unlink()
                    time.sleep(60)
                worker.retire(slots[0])
                with patch.object(worker, "delete", stall):
                    worker.clean()
            finally:
                os._exit(1)
        for _ in range(1000):
            halfway = list((worker.ROOT / "retired").iterdir())
            if halfway and not (halfway[0] / "content").exists():
                break
            time.sleep(0.01)
        os.kill(child, signal.SIGKILL)
        os.waitpid(child, 0)
        self.assertEqual(len(list((worker.ROOT / "retired").iterdir())), 1)
        worker.clean()
        self.assertEqual(self.left(*slots, left), [False, False, False, True, False])

    def test_what_a_job_leaves_while_another_clean_up_runs_goes_without_a_later_job(self):
        older = self.warm("repo")
        running = worker.lock(worker.ROOT / "cleanup.lock")  # It has already listed what to delete.
        with worker.lock(older / "lock"), worker.workspace("repo", False) as slot:
            pass
        time.sleep(0.5)  # The job's own clean-up has started, and must not give up.
        self.assertEqual(self.left(older, slot), [True, True])
        running.close()
        self.wait_for_cleanups()
        self.assertEqual(self.left(older, slot), [False, True])

    def test_clean_ups_and_jobs_at_once_keep_every_workspace_in_use(self):
        original = worker.delete

        def slow(folder):
            time.sleep(0.02)
            original(folder)

        for n in range(8):
            self.warm(f"old{n % 2}", used=n)
        problems = []

        def job(n):
            try:
                with worker.workspace(f"repo{n % 2}", False) as slot:
                    (slot / f"marker{n}").touch()
                    time.sleep(0.05)
                    if not (slot / f"marker{n}").exists():
                        problems.append(n)
            except Exception as error:
                problems.append(error)

        with patch.object(worker, "delete", slow):
            threads = [Thread(target=job, args=(n,)) for n in range(8)] + [Thread(target=worker.clean) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            self.wait_for_cleanups()
        self.assertEqual(problems, [])
        self.assertEqual(self.left(), [])
        names = sorted(path.name[:-9] for path in worker.WORKSPACES.iterdir())
        self.assertEqual(names, ["old0", "old1", "repo0", "repo1"])

    @contextmanager
    def process_in(self, folder, code="pass"):
        """Run a process of this account that works in a folder, and then in `/` if `code` says so."""
        with subprocess.Popen([sys.executable, "-c", f"import os, socket\n{code}\nprint(flush=True)\ninput()"], cwd=folder,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            process.stdout.readline()
            try:
                yield
            finally:
                process.communicate(b"\n")

    def test_what_a_killed_job_left_goes_once_no_process_uses_it(self):
        worker.make_folders()
        left = worker.ROOT / "tmp" / "left0000"
        for use in ("pass", "file = open('file', 'w'); os.chdir('/')",
                    "server = socket.socket(socket.AF_UNIX); server.bind(os.getcwd() + '/socket'); server.listen(); os.chdir('/')"):
            left.mkdir()
            os.utime(left, (1, 1))
            with self.subTest(use), self.process_in(left, use):
                worker.clean()
                self.assertEqual(self.left(left), [True])
            worker.clean()
            self.assertEqual(self.left(left), [False])

    def test_what_nobody_can_tell_the_use_or_the_maker_of_stays(self):
        worker.make_folders()
        left, other = (worker.ROOT / "tmp" / name for name in ("left0000", "Somebody else's"))
        for folder in (left, other):
            folder.mkdir()
        with patch.object(worker, "open_files", lambda: None):
            worker.clean()
        self.assertEqual(self.left(left, other), [True, True])
        worker.clean()
        self.assertEqual(self.left(left, other), [False, True])

    def test_nothing_that_a_job_names_like_a_fleet_file_stops_a_clean_up(self):
        def replace(path, make):
            path.unlink()
            make(path)

        worker.make_folders()
        for make in (os.mkfifo, os.mkdir, Path.touch, lambda path: path.symlink_to(self.root / "target")):
            left = worker.ROOT / "tmp" / "left0000"
            left.mkdir()
            make(left / "lock")
            slot, branches = self.warm("repo"), self.warm("repo", branches=["topic"])
            newer = self.warm("repo", used=1)
            replace(slot / "lock", make)
            replace(branches / "branches", make)
            for folder in (slot, branches):
                os.utime(folder, (time.time() - 2000,) * 2)
            done = Thread(target=worker.clean, daemon=True)
            done.start()
            done.join(60)
            self.assertFalse(done.is_alive(), make)
            self.assertEqual(self.left(left, slot, branches, newer), [False, False, False, True])
            self.assertFalse((self.root / "target").exists())
            worker.delete(newer)

    def outside(self, name):
        """A folder that is not the fleet's, with a read-only file and folder, and a file that anyone could delete."""
        folder = self.root / "outside" / name
        (folder / "keep").mkdir(parents=True)
        (folder / "file").write_text("keep")
        (folder / "keep" / "file").write_text("keep")
        (folder / "keep" / "file").chmod(0o444)
        (folder / "keep").chmod(0o555)
        self.addCleanup(lambda: (folder / "keep").chmod(0o755))
        return folder

    def assert_intact(self, *folders):
        for folder in folders:
            file = folder / "keep" / "file"
            self.assertTrue(file.exists() and (folder / "file").exists(), folder.name)
            self.assertEqual([oct(path.stat().st_mode & 0o777) for path in (file, file.parent)], ["0o444", "0o555"])

    def test_a_clean_up_removes_links_and_never_what_they_lead_to(self):
        worker.make_folders()
        names = ("retired", "tmp", "workspace", "inside", "store", "downloads", "repository", "cache", "evidence")
        outside = {name: self.outside(name) for name in names}
        store = worker.package_store()
        (worker.ROOT / "downloads").rmdir()
        (store.parent / "9999-98").symlink_to(outside["store"])
        (worker.ROOT / "downloads").symlink_to(outside["downloads"])
        (worker.ROOT / "retired" / "link").symlink_to(outside["retired"])
        (worker.ROOT / "tmp" / "link0000").symlink_to(outside["tmp"])
        (worker.WORKSPACES / "repo-link0000").symlink_to(outside["workspace"])
        (outside["workspace"] / "lock").touch()
        slot = self.warm("repo")
        with worker.workspace("repo", False) as used:  # The link is newer.
            self.assertEqual(used, slot)
        self.wait_for_cleanups()
        (slot / "read-only").mkdir()
        (slot / "read-only" / "link").symlink_to(outside["inside"])
        os.link(outside["inside"] / "keep" / "file", slot / "read-only" / "hard-link")
        (slot / "read-only").chmod(0o500)
        cache = self.root / "cache"
        (cache / "repo" / "ios-evidence").mkdir(parents=True)
        (cache / "moved").symlink_to(outside["repository"])
        (cache / "repo" / "npm").symlink_to(outside["cache"])
        (cache / "repo" / "ios-evidence" / "j1").symlink_to(outside["evidence"])
        own = cache / "repo" / "bazel-disk"
        own.mkdir()
        with patch.object(worker, "SMALL", True), self.disk(1, MIN_FREE=9, TRIM_BELOW=9, BUDGET=1):
            worker.clean()
        self.assertEqual(self.left(slot, own, store), [False, False, False])
        self.assertEqual(list((worker.ROOT / "tmp").iterdir()), [])
        self.assert_intact(*outside.values())
        with worker.workspace("repo", False) as slot:
            self.assertFalse(slot.is_symlink())
            (slot / "src").symlink_to(outside["inside"])
        with worker.workspace("repo", True) as again:
            self.assertEqual((again, list(again.iterdir())), (slot, [slot / "lock"]))
        self.assert_intact(*outside.values())

    def test_what_a_link_in_the_caches_leads_to_does_not_count(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "content").write_bytes(os.urandom(5 * 2**20))
        (outside / "cache").mkdir()
        (outside / "cache" / "content").write_bytes(os.urandom(5 * 2**20))
        slot = self.warm("repo")
        evidence = self.root / "cache" / "repo" / "ios-evidence"
        evidence.mkdir(parents=True)
        for link in (self.root / "cache" / "moved", self.root / "cache" / "repo" / "npm", evidence / "j1"):
            link.symlink_to(outside)
            with self.subTest(link.name), patch.object(worker, "SMALL", True), self.disk(100, BUDGET=4):
                worker.clean()
                self.assertEqual(self.left(slot, link), [True, True])
            link.unlink()

    def test_only_what_the_fleet_named_counts_as_a_package_store(self):
        worker.make_folders()
        stores = worker.ROOT / "pnpm-stores"
        old, recent, other = (stores / name for name in ("2020-01", "2020-02", "someone's backup"))
        for folder in (old, recent, other):
            folder.mkdir()
        (stores / "9999-98").symlink_to(self.root)
        worker.clean()
        self.assertEqual(self.left(old, recent, other), [True, True, True])
        with self.disk(1, MIN_FREE=9, TRIM_BELOW=9):
            worker.clean()
        self.assertEqual(self.left(old, recent, other), [False, False, True])

    def test_nothing_outside_the_folders_of_the_fleet_can_be_deleted(self):
        worker.make_folders()
        outside = self.outside("login")
        (worker.ROOT / "link").symlink_to(outside.parent)
        for path in (outside, worker.ROOT / "link" / "login", worker.ROOT, worker.ROOT / "tmp" / ".." / ".."):
            with self.assertRaises(PermissionError):
                worker.delete(path)
            with patch.object(worker, "package_stores", lambda: [path, path, path]):
                worker.clean()
        self.assert_intact(outside)

    def test_a_linked_fleet_folder_is_cleaned_where_it_is(self):
        disk = self.root / "second-disk"
        disk.mkdir()
        worker.ROOT.parent.mkdir(parents=True)
        worker.ROOT.symlink_to(disk)
        older, newer = self.warm("repo"), self.warm("repo", used=1)
        worker.clean()
        self.assertEqual(self.left(older, newer), [False, True])

    def test_no_job_uses_a_workspace_whose_lock_is_not_a_file_of_its_own(self):
        (self.root / "file").touch()
        for make in (os.mkfifo, lambda path: path.symlink_to(self.root / "file")):
            slot = self.warm("repo")
            (slot / "lock").unlink()
            make(slot / "lock")
            with worker.workspace("repo", False) as used:
                self.assertNotEqual(used, slot)
            self.wait_for_cleanups()
            worker.delete(used)

    def test_a_job_that_lost_its_lock_file_keeps_its_workspace(self):
        with worker.workspace("repo", False) as slot:
            (slot / "lock").unlink()
            with self.process_in(slot):  # As its command does.
                with worker.workspace("repo", False) as other:
                    self.assertNotEqual(other, slot)
                worker.clean()
                self.assertTrue(slot.exists())

    def test_a_job_gets_an_empty_folder_while_a_process_still_uses_the_last_one(self):
        with worker.workspace("repo", False) as slot:
            left = worker.ROOT / "tmp" / slot.name[-8:]
            left.mkdir()
            with self.process_in(left, "file = open('file', 'w')"):
                with worker.temporary_folder(slot) as folder:
                    self.assertEqual(list(folder.iterdir()), [])
                    worker.clean()
                    moved, = (path for path in left.parent.iterdir() if path != folder)
                    self.assertTrue((moved / "file").exists())
        worker.clean()
        self.assertEqual(list(left.parent.iterdir()), [])

    def test_a_clean_up_leaves_the_folders_of_the_account_alone(self):
        folder = self.root / "T"
        old = folder / "server"
        old.mkdir(parents=True)
        (old / "data").touch()
        for path in (old / "data", old):
            os.utime(path, (1, 1))
        tools = self.root / "bin"
        tools.mkdir()
        (tools / "getconf").write_text(f"#!/bin/sh\necho {folder}\n")  # macOS names the temporary folder of an account with it.
        (tools / "getconf").chmod(0o755)
        with patch.dict(os.environ, PATH=f"{tools}:{os.environ['PATH']}"), self.disk(1, MIN_FREE=9, TRIM_BELOW=9, BUDGET=1):
            worker.clean()
        self.assertTrue((old / "data").exists())

    def test_a_job_does_not_leave_processes_behind(self):
        with worker.workspace("repo", False) as slot:
            server = subprocess.Popen(["sh", "-c", "sleep 60; :", str(slot)], start_new_session=True)
        self.assertNotEqual(server.wait(timeout=10), 0)

    def test_workspaces_share_one_package_store_and_old_stores_go(self):
        worker.make_folders()
        for week in ("2020-01", "2020-02"):
            (worker.ROOT / "pnpm-stores" / week).mkdir()
        code, log = self.run_fleet('printf "store=%s\\n" "$pnpm_config_store_dir"')
        self.assertEqual(code, 0, log)
        self.wait_for_cleanups()
        old, store = sorted((worker.ROOT / "pnpm-stores").iterdir())
        self.assertEqual(old.name, "2020-02")
        self.assertIn(f"store={store}\n", log)

    def test_a_workspace_that_cannot_be_moved_does_not_stop_the_clean_up(self):
        old, other = self.warm("repo"), self.warm("repo", used=1)
        original = Path.rename

        def refuse(path, target):
            if path == old:
                raise PermissionError
            return original(path, target)

        with patch.object(Path, "rename", refuse):
            worker.clean()
        self.assertEqual(self.left(old, other), [True, False])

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
            browsers = worker.ROOT / "downloads" / "browsers"
            fetches = [f"cli.js install --only-shell chromium {browsers}"] * 2 + [f"install.js    {browsers}"]
            self.assertEqual(sorted(calls.read_text().splitlines()), fetches)
            calls.unlink()
            self.run_prepared(setup="force")  # Installs the same packages again, which can remove what was fetched.
            self.assertEqual(sorted(calls.read_text().splitlines()), fetches)

    def test_temporary_files_stay_out_of_dot_folders_and_are_removed(self):
        code, log = self.run_prepared('touch "$TMPDIR/file" && echo "tmp=$TMPDIR" && exit 3')
        self.assertEqual(code, 3, log)
        folder = Path(re.search("tmp=(.*)", log)[1])
        self.assertNotIn("/.", str(folder))
        self.assertFalse(folder.exists())
        left = folder.with_name(folder.name[:-8] + "leftover")  # By a stopped job.
        left.mkdir()
        (left / "old").touch()
        code, log = self.run_prepared('ls "$TMPDIR" | wc -l && echo "tmp=$TMPDIR" && stat -c %a "$TMPDIR" 2>/dev/null || stat -f %Lp "$TMPDIR"')
        self.assertEqual(code, 0, log)
        self.assertRegex(log, r"(?m)^\s*0$")
        self.assertRegex(log, r"(?m)^700$")
        self.assertFalse(left.exists())
        self.assertNotIn(f"tmp={folder}\n", log)  # Another job may still be removing the old name.

    def test_a_job_removes_only_folders_that_no_running_job_can_own(self):
        with patch.object(fleet, "TEMPORARY", self.root):
            running = Path(fleet.temporary_folder(Path("repo-aaaaaaaa")))
            os.utime(running, (1, 1))  # As unpacking an archive into it does.
            fleet.temporary_folder(Path("repo-bbbbbbbb"))
            self.assertTrue(running.exists())
            with patch.object(fleet.time, "time", return_value=fleet.time.time() + 2 * 86400):
                fleet.temporary_folder(Path("repo-bbbbbbbb"))
            self.assertFalse(running.exists())

    def test_a_job_keeps_an_old_folder_that_a_process_uses(self):
        with patch.object(fleet, "TEMPORARY", self.root):
            held = Path(fleet.temporary_folder(Path("repo-aaaaaaaa")))
            with self.process_in(held), patch.object(fleet.time, "time", return_value=fleet.time.time() + 2 * 86400):
                for name in ("repo-aaaaaaaa", "repo-bbbbbbbb"):
                    fleet.temporary_folder(Path(name))
                self.assertTrue(held.exists())
            with patch.object(fleet, "open_files", lambda: None):
                fleet.temporary_folder(Path("repo-aaaaaaaa"))
            self.assertTrue(held.exists())
            fleet.temporary_folder(Path("repo-aaaaaaaa"))
            self.assertFalse(held.exists())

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
        root = account / ".cache" / "xyops-fleet"
        with patch.object(worker, "ROOT", root), patch.object(worker, "WORKSPACES", root / "workspaces"):
            code, log = self.run_fleet(argv=fleet.prepared(["cargo"], "auto"))
            self.wait_for_cleanups()
        self.assertEqual(code, 0, log)
        self.assertIn(f"{account}/.rustup {root}/downloads/cargo\n", log)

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
        source = Path(worker.__file__).read_text().replace('"/usr/local/libexec/xyops-mac-fleet"', repr(str(sudo)))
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
        self.assertIn(b"after: 0 workspaces, 0 retired", cleaned.stdout)
        self.assertTrue((self.root / ".cache" / "xyops-fleet" / "workspaces").is_dir())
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


if __name__ == "__main__":
    main()
