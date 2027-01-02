#!/usr/bin/env python3
"""Fleet tests: the real client and worker code, local Git repositories and a fake xyOps conductor."""

from argparse import Namespace
from contextlib import contextmanager, redirect_stderr
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import Mock, patch
import base64
import importlib.machinery
import importlib.util
import json
import os
import re
import subprocess
import sys


def load(name, file):
    loader = importlib.machinery.SourceFileLoader(name, str(Path(__file__).with_name(file)))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


sys.dont_write_bytecode = True
fleet = load("fleet", "fleet")
worker = load("fleet_worker", "fleet-worker.py")
OPTIONS = Namespace(timeout=60, setup="auto", clean=False)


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
            "ROOT": self.root / "fleet", "WORKSPACES": self.root / "fleet" / "workspaces", "MIN_FREE": 0,
            "TRIM_BELOW": 0, "ADMIT": str(self.admit),
            "toolchain": lambda *_: None,
            "JS_SETUPS": {"pnpm-lock.yaml": f"echo run >> {self.installs}; test ! -e fail && "
                                            "mkdir -p node_modules && cp pnpm-lock.yaml node_modules/lock"},
        }.items():
            patcher = patch.object(worker, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.sent = []

    def snapshot(self, allow_secrets=False):
        scratch = TemporaryDirectory(dir=self.root)
        self.addCleanup(scratch.cleanup)
        with chdir(self.src):
            return fleet.Snapshot(scratch.name, allow_secrets)

    def run_fleet(self, script="true", *, argv=None, setup="auto", clean=False):
        """Run one job as the worker does, with the pack handed over directly. Return its exit code and log."""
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
        return code, log.read_text()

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
        with worker.workspace(repo, False):  # Another job holds the first workspace.
            self.run_fleet()
        self.assertEqual(len(self.workspaces()), 2)
        self.assertGreater(self.sent[0], 100_000)
        self.assertLess(max(self.sent[1:]), 1000)

    def test_cache_size_does_not_limit_active_workspaces(self):
        with patch.object(worker, "WORKSPACE_CACHE_SIZE", 1):
            with worker.workspace("repo", False) as first:
                marker = first / "active"
                marker.touch()
                with worker.workspace("repo", False) as second:
                    self.assertNotEqual(first, second)
                    self.assertTrue(marker.exists())
                self.assertTrue(marker.exists())
            with worker.workspace("repo", False) as reused:
                self.assertIn(reused, (first, second))
                self.assertEqual(list(worker.WORKSPACES.iterdir()), [reused])

    def finish_cleanup(self):
        """Wait until the background cleaner has let go of its lock."""
        worker.lock(worker.ROOT / "cleanup.lock").close()
        self.assertEqual(list((worker.ROOT / "retired").iterdir()), [])

    def test_a_job_removes_extra_idle_checkouts_as_it_ends_but_no_busy_one(self):
        with patch.object(worker, "WORKSPACE_CACHE_SIZE", 1):
            with worker.workspace("busy", False) as active:
                with worker.workspace("idle", False) as idle:
                    (idle / "read-only").mkdir(mode=0o500)
                self.assertFalse(idle.exists())
                self.assertTrue(active.exists())
            self.assertTrue(active.exists())
        self.finish_cleanup()

    def test_a_job_does_not_leave_processes_behind(self):
        with worker.workspace("repo", False) as slot:
            server = subprocess.Popen(["sh", "-c", "sleep 60; :", str(slot)], start_new_session=True)
        self.assertNotEqual(server.wait(timeout=10), 0)

    def test_pnpm_uses_the_shared_package_store(self):
        code, log = self.run_fleet('printf "store=%s\\n" "$pnpm_config_store_dir"')
        self.assertEqual(code, 0, log)
        self.assertIn(f"store={worker.package_store()}\n", log)

    def test_workspaces_share_one_package_store_and_old_stores_go(self):
        with worker.workspace("repo", False):
            for week in ("2020-01", "2020-02"):
                (worker.ROOT / "pnpm-stores" / week).mkdir(parents=True)
            store = worker.package_store()
            self.assertEqual(worker.package_store(), store)
            self.assertEqual([path.name for path in sorted(store.parent.iterdir())], ["2020-02", store.name])
        self.finish_cleanup()

    def test_idle_workspaces_go_before_the_disk_is_too_full_for_new_jobs(self):
        with worker.workspace("old", False) as old:
            pass
        with patch.object(worker, "TRIM_BELOW", float("inf")), worker.workspace("new", False) as new:
            self.assertEqual(list(worker.WORKSPACES.iterdir()), [new])
        self.assertFalse(old.exists())

    def test_a_workspace_that_cannot_be_evicted_does_not_fail_the_job(self):
        with patch.object(worker, "WORKSPACE_CACHE_SIZE", 1):
            with worker.workspace("old", False) as old:
                pass
            with patch.object(Path, "rename", side_effect=PermissionError):
                with worker.workspace("new", False) as new:
                    self.assertTrue(new.exists())
            self.assertTrue(old.exists())
            with worker.workspace("new", False):
                self.assertFalse(old.exists())
        self.finish_cleanup()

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
        env = {**os.environ, "PATH": f"{sudo.parent}:{os.environ['PATH']}", "data_fleet": "payload", "JOB_BASE_URL": "x"}
        quick = subprocess.run([sys.executable, str(script)], env={**env, "data_fleet": "quick"},
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.assertEqual((quick.returncode, quick.stderr), (7, b""))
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
