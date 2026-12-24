#!/usr/bin/env python3
"""Run the release builds' Bazel setup from the sparse checkout they declare.

Release builds load setup-bazel from `.release-automation`, a sparse checkout
of the workflow revision inside the source being released. Other CI jobs load
it from a full checkout, where a file missing from the sparse one still
resolves. These tests take the sparse paths and the action's own step scripts
from the workflows. Downloads are stubbed and nothing is built or published.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ("release.yml", "release-beta.yml")
HELPERS = ".release-automation"
RUNNERS = (("Linux", "X64"), ("Linux", "ARM64"), ("macOS", "ARM64"), ("Windows", "X64"))
GENERATOR = "cargo-bazel-aarch64-unknown-linux-musl"
ACTION_FILE = re.compile(r"\$(?:env:)?GITHUB_ACTION_PATH/([\w./-]+)")

# Write the requested output file without using the network.
CURL_STUB = """#!/usr/bin/env bash
set -euo pipefail
cat > /dev/null
while (($#)); do
  if [[ "$1" == --output ]]; then
    printf 'stub\\n' > "$2"
    exit 0
  fi
  shift
done
echo 'curl stub: expected --output' >&2
exit 2
"""
# Windows runners convert the temporary directory; this host needs no conversion.
CYGPATH_STUB = """#!/usr/bin/env bash
printf '%s\\n' "${@: -1}"
"""


def git(directory: Path, *args: str, stdin: str | None = None) -> None:
    subprocess.run(["git", "-C", str(directory), *args], check=True, input=stdin, text=True)


def build_steps(workflow: str) -> list[dict[str, Any]]:
    text = (ROOT / ".github/workflows" / workflow).read_text(encoding="utf-8")
    return yaml.safe_load(text)["jobs"]["build"]["steps"]


def only(items: list[Any], description: str) -> Any:
    if len(items) != 1:
        raise AssertionError(f"expected one {description}, found {len(items)}")
    return items[0]


class ReleaseBazelSetupTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.temp = Path(temp.name)
        self.bin = self.temp / "bin"
        self.bin.mkdir()
        for name, body in (("curl", CURL_STUB), ("cygpath", CYGPATH_STUB)):
            (self.bin / name).write_text(body)
            (self.bin / name).chmod(0o755)

    def release_workspace(self, workflow: str) -> tuple[Path, Path]:
        """Lay out a release build's workspace and return it with its setup action."""
        steps = build_steps(workflow)
        checkout = only(
            [step["with"] for step in steps if step.get("with", {}).get("path") == HELPERS],
            f"{HELPERS} checkout in {workflow}",
        )
        uses = only([step["uses"] for step in steps if step.get("id") == "bazel"], "Bazel setup step")
        self.assertTrue(uses.startswith(f"./{HELPERS}/"), uses)

        workspace = self.temp / workflow
        helpers = workspace / HELPERS
        helpers.mkdir(parents=True)
        shutil.copy(ROOT / "MODULE.bazel", workspace)
        # Fetch one commit, as actions/checkout does; CI's own clone is shallow.
        git(helpers, "init", "--quiet")
        mode = "--no-cone" if checkout["sparse-checkout-cone-mode"] is False else "--cone"
        git(helpers, "sparse-checkout", "set", mode, "--stdin", stdin=checkout["sparse-checkout"])
        git(helpers, "fetch", "--quiet", "--depth=1", ROOT.as_uri(), "HEAD")
        git(helpers, "checkout", "--quiet", "--detach", "FETCH_HEAD")
        return workspace, workspace / uses

    def run_step(
        self, workspace: Path, action: Path, step_id: str, runner: tuple[str, str]
    ) -> tuple[subprocess.CompletedProcess[str], Path]:
        """Run one of the action's bash steps with the runner's environment."""
        definition = yaml.safe_load((action / "action.yml").read_text(encoding="utf-8"))
        step = only(
            [step for step in definition["runs"]["steps"] if step.get("id") == step_id],
            f"{step_id} step",
        )
        runner_temp = Path(tempfile.mkdtemp(dir=self.temp))
        for name in ("output", "env"):
            (runner_temp / name).touch()
        result = subprocess.run(
            ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step["run"]],
            cwd=workspace,
            capture_output=True,
            text=True,
            env={
                "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
                "GITHUB_WORKSPACE": str(workspace),
                "GITHUB_ACTION_PATH": str(action),
                "GITHUB_OUTPUT": str(runner_temp / "output"),
                "GITHUB_ENV": str(runner_temp / "env"),
                "RUNNER_TEMP": str(runner_temp),
                "RUNNER_OS": runner[0],
                "RUNNER_ARCH": runner[1],
                "TAILSCALE_OUTCOME": "skipped",
                "REMOTE_DOWNLOAD_OUTPUTS": "toplevel",
            },
        )
        return result, runner_temp

    def test_sparse_checkout_contains_every_file_setup_runs(self) -> None:
        for workflow in WORKFLOWS:
            with self.subTest(workflow=workflow):
                _, action = self.release_workspace(workflow)
                files = set(ACTION_FILE.findall((action / "action.yml").read_text(encoding="utf-8")))
                self.assertIn("stage_release_distfiles.sh", files)
                self.assertEqual([], sorted(name for name in files if not (action / name).is_file()))

    def test_setup_succeeds_for_every_release_runner(self) -> None:
        for workflow in WORKFLOWS:
            workspace, action = self.release_workspace(workflow)
            for runner in RUNNERS:
                with self.subTest(workflow=workflow, runner=runner):
                    result, _ = self.run_step(workspace, action, "fleet", runner)
                    self.assertEqual(0, result.returncode, result.stdout + result.stderr)

                    result, runner_temp = self.run_step(workspace, action, "release-distfiles", runner)
                    self.assertEqual(0, result.returncode, result.stdout + result.stderr)
                    self.assertIn("--distdir=", (runner_temp / "output").read_text())
                    arm_linux = runner == ("Linux", "ARM64")
                    self.assertEqual(arm_linux, GENERATOR in (runner_temp / "env").read_text())
                    self.assertEqual(arm_linux, any(runner_temp.glob(f"bazel-distfiles.*/{GENERATOR}")))

    def test_setup_rejects_a_source_with_another_rules_rust(self) -> None:
        workspace, action = self.release_workspace("release-beta.yml")
        module = workspace / "MODULE.bazel"
        pinned = module.read_text(encoding="utf-8")
        changed = re.sub(r'(name = "rules_rust", version = ")[^"]+', r"\g<1>0.0.0", pinned)
        self.assertNotEqual(pinned, changed)
        module.write_text(changed, encoding="utf-8")
        result, _ = self.run_step(workspace, action, "release-distfiles", ("Linux", "X64"))
        self.assertNotEqual(0, result.returncode)
        self.assertIn("MODULE.bazel no longer uses rules_rust", result.stdout)

    def test_setup_reports_a_missing_source_module(self) -> None:
        workspace, action = self.release_workspace("release-beta.yml")
        (workspace / "MODULE.bazel").unlink()
        result, _ = self.run_step(workspace, action, "release-distfiles", ("Linux", "X64"))
        self.assertNotEqual(0, result.returncode)
        self.assertIn("Cannot read MODULE.bazel in the source checkout.", result.stdout)


if __name__ == "__main__":
    unittest.main()
