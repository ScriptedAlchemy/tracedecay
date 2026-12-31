#!/usr/bin/env python3
"""Behavioral tests for the runner and credential policy.

The unit tests exercise one policy implementation. The repository self-checks
read this repository's own workflows, so CI runs them against proposed trees
too: `RUNNER_POLICY_ROOT` selects the tree to read (default: this checkout),
which lets the pull request guard judge a proposed tree with the base
revision's tests.
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import tempfile
import unittest
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parent.parent
POLICY_PATH = ROOT / "scripts/check-github-hosted-runners.py"
REPOSITORY_ROOT = Path(os.environ.get("RUNNER_POLICY_ROOT", ROOT)).resolve()


def load_policy():
    spec = importlib.util.spec_from_file_location("github_hosted_runner_policy", POLICY_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class GitHubHostedRunnerPolicyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.policy = load_policy()

    def write_repository(
        self,
        root: Path,
        workflow: str,
        release_runners: tuple[str, ...] = ("ubuntu-22.04",),
    ) -> None:
        workflows = root / ".github/workflows"
        workflows.mkdir(parents=True)
        (workflows / "ci.yml").write_text(workflow, encoding="utf-8")
        (root / ".github/release-targets.json").write_text(
            json.dumps(
                {
                    "include": [
                        {"name": f"target-{index}", "runner": runner}
                        for index, runner in enumerate(release_runners)
                    ]
                }
            ),
            encoding="utf-8",
        )

    def assert_rejected(
        self,
        workflow: str,
        release_runners: tuple[str, ...] = ("ubuntu-22.04",),
    ) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.write_repository(root, workflow, release_runners)
            with self.assertRaises(self.policy.PolicyViolation):
                self.policy.validate_repository(root)

    def test_rejects_explicit_self_hosted_runner(self) -> None:
        self.assert_rejected(
            "jobs:\n  test:\n    runs-on: [self-hosted, linux, x64]\n"
        )

    def test_rejects_custom_runner_label(self) -> None:
        self.assert_rejected("jobs:\n  test:\n    runs-on: tracedecay-linux-64core\n")

    def test_mac_is_limited_to_owner_code_in_an_approved_job(self) -> None:
        job = "jobs:\n  macos-test:\n    runs-on: "
        selector = "${{ " + self.policy.OWNER_MAC + " || 'macos-26' }}"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.write_repository(root, job + selector)
            self.policy.validate_repository(root)
        self.assert_rejected(job + "tracedecay-m1-pro")
        self.assert_rejected(job.replace("macos-test", "other") + selector)
        for condition in (
            "github.repository == 'ScriptedAlchemy/tracedecay'",
            "github.actor_id == github.repository_owner_id",
            "github.event.pull_request.user.id == github.repository_owner_id",
            "github.event.pull_request.head.repo.full_name == github.repository",
        ):
            with self.subTest(condition=condition):
                self.assert_rejected(job + selector.replace(condition, "true"))

    def test_release_tag_run_may_use_the_mac_only_from_this_repository(self) -> None:
        name = "td-remote-t3-bazel.yml"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / name

            def validate(selector: str, job: str = "integration") -> None:
                path.write_text(f"jobs:\n  {job}:\n    runs-on: {selector}")
                self.policy.validate_workflow(path)

            current, with_tag = (
                "${{ " + route + " }}" for route in self.policy.MAC_JOBS[(name, "integration")]
            )
            validate(current)
            validate(with_tag)
            with self.assertRaises(self.policy.PolicyViolation):
                validate(with_tag, "other")
            for condition in (
                "github.repository == 'ScriptedAlchemy/tracedecay'",
                "github.actor_id == '41898282'",
                "github.event_name == 'workflow_dispatch'",
                "startsWith(github.ref, 'refs/tags/v')",
            ):
                with self.subTest(condition=condition):
                    with self.assertRaises(self.policy.PolicyViolation):
                        validate(with_tag.replace(condition, "true", 1))

    def test_release_build_may_use_the_mac_only_from_the_bot_on_master(self) -> None:
        for name in ("release.yml", "release-beta.yml"):
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / name

                def validate(selector: str) -> None:
                    path.write_text(f"jobs:\n  build:\n    runs-on: {selector}")
                    self.policy.validate_workflow(path)

                current, with_bot = (
                    "${{ " + route + " }}" for route in self.policy.MAC_JOBS[(name, "build")]
                )
                self.assertIn("github.ref == 'refs/heads/master'", with_bot)
                validate(current)
                validate(with_bot)
                for condition in (
                    "matrix.name == 'aarch64-macos'",
                    "github.repository == 'ScriptedAlchemy/tracedecay'",
                    "github.actor_id == '41898282'",
                    "github.event_name == 'workflow_dispatch'",
                    "github.ref == 'refs/heads/master'",
                ):
                    with self.subTest(workflow=name, condition=condition):
                        with self.assertRaises(self.policy.PolicyViolation):
                            validate(with_bot.replace(condition, "true", 1))

    def test_mac_rehearsal_still_checks_the_other_matrix_runners(self) -> None:
        workflow = """jobs:
  rehearse:
    runs-on: ${{ ROUTE }}
    strategy:
      matrix:
        include:
          - {target: linux, runner: '"LABEL"'}
"""
        current, with_bot = self.policy.MAC_JOBS[("t3-companion-rehearsal.yml", "rehearse")]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "t3-companion-rehearsal.yml"

            def validate(route: str, label: str = "ubuntu-22.04") -> None:
                path.write_text(workflow.replace("ROUTE", route).replace("LABEL", label))
                self.policy.validate_workflow(path)

            for route in (current, with_bot):
                validate(route)
                with self.assertRaises(self.policy.PolicyViolation):
                    validate(route, "tracedecay-m1-pro")
            for condition in ("github.actor_id == '41898282'", "github.ref == 'refs/heads/master'"):
                with self.subTest(condition=condition):
                    with self.assertRaises(self.policy.PolicyViolation):
                        validate(with_bot.replace(condition, "true", 1))

    def test_rejects_runner_group(self) -> None:
        self.assert_rejected(
            "jobs:\n  test:\n    runs-on:\n      group: release-runners\n"
        )

    def test_rejects_custom_runner_from_release_manifest(self) -> None:
        self.assert_rejected(
            "jobs:\n  build:\n    runs-on: ${{ matrix.runner }}\n",
            ("tracedecay-arm64",),
        )

    def test_rejects_custom_runner_from_inline_matrix(self) -> None:
        self.assert_rejected(
            """jobs:
  test:
    runs-on: ${{ fromJSON(matrix.runner) }}
    strategy:
      matrix:
        include:
          - runner: '\"tracedecay-macos\"'
"""
        )

    def test_rejects_unbound_dynamic_runner_expression(self) -> None:
        self.assert_rejected(
            "jobs:\n  test:\n    runs-on: ${{ inputs.runner }}\n"
        )

    def test_accepts_literal_hosted_runner_choices(self) -> None:
        workflow = """jobs:
  test:
    runs-on: ${{ matrix.lane == 'product' && 'ubuntu-24.04' || 'ubuntu-24.04-arm' }}
"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.write_repository(root, workflow)
            self.policy.validate_repository(root)

    def test_accepts_macos_ci_with_older_release_runner(self) -> None:
        workflow = "jobs:\n  test:\n    runs-on: macos-26\n"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.write_repository(root, workflow, ("macos-14",))
            self.policy.validate_repository(root)

    def test_accepts_ubuntu_ci_with_older_release_runner(self) -> None:
        for runner in ("ubuntu-26.04", "ubuntu-26.04-arm"):
            with self.subTest(runner=runner), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                self.write_repository(root, f"jobs:\n  test:\n    runs-on: {runner}\n")
                self.policy.validate_repository(root)

    def test_rejects_custom_runner_in_either_literal_choice(self) -> None:
        for first, second in (
            ("self-hosted", "ubuntu-24.04-arm"),
            ("ubuntu-24.04", "tracedecay-linux-64core"),
        ):
            with self.subTest(first=first, second=second):
                self.assert_rejected(
                    "jobs:\n  test:\n    runs-on: ${{ matrix.lane == 'product' "
                    f"&& '{first}' || '{second}' }}}}\n"
                )

    def test_rejects_dynamic_runner_choice(self) -> None:
        self.assert_rejected(
            "jobs:\n  test:\n    runs-on: ${{ matrix.lane == 'product' "
            "&& 'ubuntu-24.04' || inputs.runner }}\n"
        )


def pull_request_group(workflow: dict) -> str:
    """The concurrency group of a workflow for PR 53."""
    context = {
        "github.workflow": workflow["name"],
        "github.event_name": "pull_request",
        "github.event.pull_request.number": "53",
    }

    # The base revision's tests read proposed trees, so never pass this text to eval.
    def value(expression: re.Match) -> str:
        for option in expression[1].split("||"):
            for term in option.split("&&"):
                name, operator, literal = re.fullmatch(
                    r"\s*(.+?)(?:\s*([!=]=)\s*'(.*)')?\s*", term
                ).groups()
                result = context.get(name, name.strip("'"))
                if operator:
                    result = (result == literal) == (operator == "==")
                if not result:
                    break
            if result:
                return str(result)
        return ""

    return re.sub(r"\$\{\{(.*?)\}\}", value, workflow["concurrency"]["group"])


class RepositoryWorkflowPolicyTests(unittest.TestCase):
    """Self-checks: this repository's workflows follow the same rules."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.policy = load_policy()
        cls.workflows = REPOSITORY_ROOT / ".github/workflows"

    def load_workflow(self, name: str) -> dict:
        path = self.workflows / name
        return yaml.safe_load(path.read_text(encoding="utf-8")) or {}

    def test_workflows_satisfy_the_runner_policy(self) -> None:
        self.policy.validate_repository(REPOSITORY_ROOT)

    def test_every_push_to_a_pull_request_replaces_its_runs(self) -> None:
        for path in self.workflows.glob("*.y*ml"):
            # Cleanup runs when a PR closes.
            if path.stem == "pr-run-cleanup":
                continue
            workflow = self.load_workflow(path.name)
            events = workflow.get("on", workflow.get(True, {}))
            if "pull_request" not in events:
                continue
            with self.subTest(workflow=path.name):
                self.assertEqual(
                    events["pull_request"]["types"],
                    ["opened", "synchronize", "reopened", "ready_for_review"],
                )
                self.assertRegex(pull_request_group(workflow), r"-53(-default)?$")
                self.assertNotIn(workflow["concurrency"]["cancel-in-progress"], (False, None))

    def test_closing_a_pull_request_cancels_every_group(self) -> None:
        workflows = [self.load_workflow(path.name) for path in self.workflows.glob("*.y*ml")]
        groups = {
            pull_request_group(workflow)
            for workflow in workflows
            if "pull_request" in workflow.get(True, {}) and workflow["name"] != "Pull request run hygiene"
        }
        cancel = self.load_workflow("pr-run-cleanup.yml")["jobs"]["cancel"]
        number = "${{ github.event.pull_request.number }}"
        matrix = cancel["strategy"]["matrix"]["group"]
        self.assertEqual({group.replace(number, "53") for group in matrix}, groups)

    def test_required_checks_keep_their_names_when_skipped(self) -> None:
        jobs = self.load_workflow("ci.yml")["jobs"]
        conditional = {
            "debug-cli": "Build debug CLI",
            "host-stock-integration": "Claude Code + OpenCode integration (stock)",
            "dashboard": "Dashboard",
            "shipped-result": "Shipped CLI build (x86_64-linux)",
        }
        # The base revision checks the proposed tree, including the change
        # that removes the Cargo workspace and its Clippy job together.
        if any((REPOSITORY_ROOT / name).exists() for name in ("Cargo.toml", "rust-toolchain.toml")):
            conditional["clippy"] = "Clippy"
        else:
            self.assertTrue((REPOSITORY_ROOT / "engine/node/BUILD.bazel").is_file())
            self.assertNotIn("clippy", jobs)
        manual = {
            "benchmark-harness": "Benchmark harness self-tests",
            "macos-test": "Test macOS",
            "windows-test": "Test Windows",
        }
        for key, name in {**conditional, **manual}.items():
            self.assertEqual(jobs[key]["name"], name)
        gate = jobs["feature-gates"]
        for key in conditional:
            self.assertIn(key, gate["needs"])
            self.assertIn(f"needs.{key}.result", str(gate["steps"]))

    def test_jobs_posting_commit_statuses_run_no_repository_code(self) -> None:
        writers = []
        for name in sorted(path.name for path in self.workflows.glob("*.y*ml")):
            jobs = self.load_workflow(name).get("jobs") or {}
            for job_name, job in jobs.items():
                if not isinstance(job, dict):
                    continue
                if (job.get("permissions") or {}).get("statuses") == "write":
                    writers.append((name, job_name, job))
        for name, job_name, job in writers:
            for step in job.get("steps", []):
                uses = str(step.get("uses", ""))
                self.assertNotIn(
                    "actions/checkout",
                    uses,
                    f"{name} job {job_name!r} checks out code while holding statuses: write",
                )
                self.assertNotIn(
                    "download-artifact",
                    uses,
                    f"{name} job {job_name!r} imports artifacts while holding statuses: write",
                )

    def test_fleet_enrollment_requires_a_github_hosted_runner(self) -> None:
        action = yaml.safe_load(
            (REPOSITORY_ROOT / ".github/actions/setup-bazel/action.yml").read_text(
                encoding="utf-8"
            )
        )
        steps = action["runs"]["steps"]
        enrollment = next(
            index for index, step in enumerate(steps) if step.get("id") == "tailscale"
        )
        guards = [
            step
            for step in steps[:enrollment]
            if step.get("if") == "inputs.tailscale-client-id != ''"
        ]
        self.assertTrue(guards, "enrollment has no separate guard step")
        self.assertTrue(
            any("runner.environment" in str(step.get("env", {})) for step in guards),
            "no step before Tailscale enrollment inspects runner.environment",
        )



if __name__ == "__main__":
    unittest.main()
