#!/usr/bin/env python3
"""Run the real commit-msg hook in a linked worktree with a stand-in pnpm."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


HOOK = Path(__file__).resolve().parents[1] / ".githooks" / "commit-msg"


class CommitMsgHookTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="tracedecay-hook-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name).resolve()
        self.primary = root / "primary"
        self.worktree = root / "worktree"
        self.lint_cwd = root / "lint-cwd"
        binaries = root / "bin"
        binaries.mkdir()
        pnpm = binaries / "pnpm"
        pnpm.write_text(f"#!{sys.executable}\nimport os\nopen({str(self.lint_cwd)!r}, 'w').write(os.getcwd())\n")
        pnpm.chmod(0o755)
        self.env = {
            **{k: v for k, v in os.environ.items() if not k.startswith("GIT_")},
            "HOME": str(root),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "PATH": str(binaries) + os.pathsep + os.environ["PATH"],
        }
        self.primary.mkdir()
        self.git(self.primary, "init", "-q")
        self.git(self.primary, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q",
                 "--allow-empty", "-m", "initial")
        self.git(self.primary, "worktree", "add", "-q", str(self.worktree))
        commitlint = self.primary / "node_modules/.bin/commitlint"
        commitlint.parent.mkdir(parents=True)
        commitlint.touch()

    def git(self, cwd, *args):
        subprocess.run(["git", *args], cwd=cwd, env=self.env, check=True, capture_output=True)

    def run_hook(self, cwd):
        message = cwd / "MSG"
        message.write_text("fix(scripts): probe\n")
        return subprocess.run(["bash", str(HOOK), str(message)], cwd=cwd, env=self.env,
                              capture_output=True, text=True)

    def test_worktree_with_empty_node_modules_lints_from_the_primary_checkout(self):
        # scripts/dev --live leaves empty node_modules mount points in the checkout.
        (self.worktree / "node_modules").mkdir()
        result = self.run_hook(self.worktree)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.lint_cwd.read_text(), str(self.primary))

    def test_missing_commitlint_is_refused(self):
        (self.primary / "node_modules/.bin/commitlint").unlink()
        result = self.run_hook(self.worktree)
        self.assertEqual(result.returncode, 1)
        self.assertIn("commitlint is unavailable", result.stderr)
        self.assertFalse(self.lint_cwd.exists())


if __name__ == "__main__":
    unittest.main()
