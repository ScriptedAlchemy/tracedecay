#!/usr/bin/env python3
"""Exercise the real hook and Git index without requiring a Rust toolchain."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


HOOK = Path(__file__).resolve().parents[1] / ".githooks" / "pre-commit"
RAW = b"pub fn fixture( )->u32{1}\n"
FORMATTED = b"pub fn fixture() -> u32 {\n    1\n}\n"


class PreCommitHookTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="tracedecay-hook-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.repo = root / "repo"
        self.repo.mkdir()
        home = root / "home"
        home.mkdir()
        binaries = root / "bin"
        binaries.mkdir()
        # The formatter changes known fixture bytes; Git and the hook are real.
        formatter = binaries / "rustfmt"
        formatter.write_text(
            f"#!{sys.executable}\n"
            "from pathlib import Path\n"
            "import sys\n"
            f"def format_bytes(data): return data.replace({RAW!r}, {FORMATTED!r})\n"
            "if '--emit' in sys.argv:\n"
            "    sys.stdout.buffer.write(format_bytes(sys.stdin.buffer.read()))\n"
            "else:\n"
            "    for name in sys.argv[sys.argv.index('--') + 1:]:\n"
            "        path = Path(name)\n"
            "        path.write_bytes(format_bytes(path.read_bytes()))\n"
        )
        formatter.chmod(0o755)
        self.env = {
            **os.environ,
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "PATH": str(binaries) + os.pathsep + os.environ["PATH"],
        }
        self.git("init", "-q")

    def git(self, *args):
        return subprocess.run(
            ["git", *args], cwd=self.repo, env=self.env,
            check=True, capture_output=True,
        ).stdout

    def stage(self, name, content):
        (self.repo / name).write_bytes(content)
        self.git("--literal-pathspecs", "add", "--", name)

    def run_hook(self, expected=0):
        result = subprocess.run(
            [os.environ.get("TRACEDECAY_TEST_BASH", "bash"), str(HOOK)],
            cwd=self.repo, env=self.env, capture_output=True,
        )
        self.assertEqual(result.returncode, expected, result.stderr.decode())

    def assert_content(self, name, staged, working):
        self.assertEqual(self.git("show", ":" + name), staged)
        self.assertEqual((self.repo / name).read_bytes(), working)

    def test_no_staged_rust(self):
        self.stage("notes.txt", RAW)
        self.run_hook()
        self.assert_content("notes.txt", RAW, RAW)

    def test_fully_staged_names_are_formatted_and_restaged(self):
        names = ("plain.rs", "with space.rs", "with\nnewline.rs", "literal*.rs")
        for name in names:
            self.stage(name, RAW)
        self.run_hook()
        for name in names:
            self.assert_content(name, FORMATTED, FORMATTED)

    def test_unformatted_partial_content_is_refused_without_staging_edits(self):
        self.stage("partial.rs", RAW)
        self.stage("full.rs", RAW)
        working = RAW + b"// unstaged\n"
        (self.repo / "partial.rs").write_bytes(working)
        self.run_hook(expected=1)
        self.assert_content("partial.rs", RAW, working)
        self.assert_content("full.rs", RAW, RAW)

    def test_partial_filename_does_not_hide_another_staged_file(self):
        self.stage("prefix x.rs", FORMATTED)
        working = FORMATTED + b"// unstaged\n"
        (self.repo / "prefix x.rs").write_bytes(working)
        self.stage("x.rs", RAW)
        self.run_hook()
        self.assert_content("prefix x.rs", FORMATTED, working)
        self.assert_content("x.rs", FORMATTED, FORMATTED)

    def test_adjacent_partial_names_do_not_form_a_different_filename(self):
        for name in ("a.rs", "b.rs"):
            self.stage(name, FORMATTED)
            (self.repo / name).write_bytes(FORMATTED + b"// unstaged\n")
        self.stage("a.rs b.rs", RAW)
        self.run_hook()
        self.assert_content("a.rs b.rs", FORMATTED, FORMATTED)
        for name in ("a.rs", "b.rs"):
            self.assert_content(name, FORMATTED, FORMATTED + b"// unstaged\n")

    def test_git_pathspec_does_not_stage_an_unrelated_working_edit(self):
        for name in ("literal*.rs", "literal-other.rs"):
            self.stage(name, FORMATTED)
        self.git("-c", "user.name=Hook Fixture", "-c",
                 "user.email=hook-fixture@example.invalid", "commit", "-qm", "fixture")
        self.stage("literal*.rs", RAW)
        working = FORMATTED + b"// must stay unstaged\n"
        (self.repo / "literal-other.rs").write_bytes(working)
        self.run_hook()
        self.assert_content("literal*.rs", FORMATTED, FORMATTED)
        self.assert_content("literal-other.rs", FORMATTED, working)


if __name__ == "__main__":
    unittest.main()
