#!/usr/bin/env python3
"""Focused fleet tests with local Git repositories and a fake xyOps conductor."""

from contextlib import chdir, redirect_stderr
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import Mock
import base64
import json
import os
import runpy
import subprocess

FLEET = runpy.run_path(str(Path(__file__).with_name("fleet")))
Snapshot = FLEET["Snapshot"]
FleetError = FLEET["FleetError"]
MAC = FLEET["MAC"]


def git(cwd, *args, stdin=None):
    return subprocess.run(
        ["git", "-C", str(cwd), *args], stdin=stdin, check=True, stdout=subprocess.PIPE,
    ).stdout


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
        self.scratch = self.root / "scratch"
        self.scratch.mkdir()

    def test_pack_transfers_the_checkout_and_reuses_objects(self):
        (self.src / "tracked").write_text("staged\n")
        git(self.src, "add", "tracked")
        (self.src / "tracked").write_text("working\n")
        (self.src / "deleted").unlink()
        (self.src / "untracked ' file").write_text("untracked\n")
        (self.src / ".env").write_text("ignored\n")
        git(self.src, "add", "-f", ".env")
        (self.src / "node_modules").mkdir()
        (self.src / "node_modules" / "cache").write_text("ignored\n")
        os.symlink("tracked", self.src / "link")
        before = (self.src / ".git" / "index").read_bytes()
        with chdir(self.src):
            snapshot = Snapshot(self.scratch, False)
        self.assertEqual(before, (self.src / ".git" / "index").read_bytes())
        pack = self.root / "initial.pack"
        cold = snapshot.pack(pack, set())
        remote = self.root / "worker"
        remote.mkdir()
        git(remote, "init", "-q")
        with pack.open("rb") as stream:
            git(remote, "index-pack", "--stdin", stdin=stream)
        self.assertEqual(git(remote, "show", snapshot.head + ":tracked"), b"committed\n")
        self.assertEqual(git(remote, "show", snapshot.index + ":tracked"), b"staged\n")
        self.assertEqual(git(remote, "show", snapshot.tree + ":tracked"), b"working\n")
        self.assertEqual(git(remote, "show", snapshot.tree + ":untracked ' file"), b"untracked\n")
        self.assertEqual(git(remote, "show", snapshot.tree + ":link"), b"tracked")
        self.assertEqual(git(remote, "ls-tree", "--name-only", snapshot.tree).splitlines(),
                         [b".gitignore", b"link", b"tracked", b"untracked ' file"])

        cached = set(git(remote, "cat-file", "--batch-all-objects",
                         "--batch-check=%(objectname)").splitlines())
        self.assertEqual(snapshot.pack(self.root / "warm.pack", cached), 32)
        self.assertGreater(cold, 32)
        with pack.open("rb") as stream:
            self.assertNotIn(b"ignored", stream.read())

    def test_refuses_suspicious_untracked_names_and_key_material(self):
        (self.src / "credentials.json").write_text("{}")
        (self.src / "ordinary.txt").write_text("-----BEGIN OPENSSH PRIVATE KEY-----")
        (self.src / "staged.txt").write_text("-----BEGIN OPENSSH PRIVATE KEY-----")
        git(self.src, "add", "staged.txt")
        (self.src / "staged.txt").write_text("innocuous working copy")
        with chdir(self.src), self.assertRaisesRegex(FleetError, "credentials.json.*ordinary.txt.*staged.txt"):
            Snapshot(self.scratch, False)
        approved = self.root / "approved"
        approved.mkdir()
        with chdir(self.src), redirect_stderr(StringIO()) as warning:
            Snapshot(approved, True)
        self.assertIn("ordinary.txt", warning.getvalue())

    def test_targets_restrict_macs_and_send_all_eligible_groups_to_scheduler(self):
        workers = {
            "linux-id": {"hostname": "ubuntu-main", "groups": ["linux"]},
            MAC: {"title": "MacBook Pro", "groups": ["mac"]},
            "protected": {"title": "K3XJYYYX7H", "groups": ["mac"]},
            "windows-id": {"title": "MINI", "groups": ["windows"]},
        }
        targets = FLEET["targets"]
        self.assertEqual(targets("any", workers), ["linux", MAC])
        self.assertEqual(targets("linux", workers), ["linux"])
        self.assertEqual(targets("mac", workers), [MAC])
        self.assertEqual(targets("UBUNTU-MAIN", workers), ["linux-id"])
        self.assertEqual(targets("MacBook Pro", workers), [MAC])
        for selector in ("K3XJYYYX7H", "windows", "MINI", "unknown"):
            with self.assertRaises(FleetError):
                targets(selector, workers)

    def test_stream_interrupt_aborts_only_its_job(self):
        with chdir(self.src):
            snapshot = Snapshot(self.scratch, False)
        api = Mock()
        api.upload.side_effect = lambda name: f"/files/user/key/{name}"
        api.call.return_value = {"id": "job1"}
        api.events.side_effect = KeyboardInterrupt
        with redirect_stderr(StringIO()):
            result = FLEET["remote_run"](api, ["linux"], {}, snapshot, ["echo", "$(pwd)"],
                                         self.scratch, 60)
        self.assertEqual(result, 130)
        start = api.call.call_args_list[0].args
        self.assertEqual(start[0], "run_event")
        self.assertEqual(start[1]["targets"], ["linux"])
        manifest = json.loads(base64.b64decode(start[1]["input"]["data"]["fleet"]))
        self.assertEqual(manifest["argv"], ["echo", "$(pwd)"])
        api.call.assert_called_with("abort_job", {"id": "job1"})


if __name__ == "__main__":
    main()
